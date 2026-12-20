import { AGENT_KINDS, isAgentKind } from '@tboat/protocol'
import { z } from 'zod'
import { projectMounts } from '../../shared/requirement-projects.js'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { zodToJsonSchema } from 'zod-to-json-schema'
import {
  findDefaultCompletionTargets,
  isStageAssignedToUser,
  orderStages,
  resolveStageTransition,
  SubmitStageHandoffRequestSchema,
  type DispatchStageTasksRequestInput,
  type DispatchStageTasksResponse,
  type Requirement,
  type RequirementGroupContextResponse,
  type RequirementStage,
  type SearchRequirementGroupResponse,
  type SubmitStageHandoffRequestInput,
  type SubmitStageHandoffResponse
} from '@tboat/protocol'
import type {
  AgentKind,
  CollectRequirementGitRefsInput,
  CollectRequirementGitRefsResult,
  CreateRequirementSessionInput,
  CreateRequirementSessionResult,
  LocalMessage,
  LocalMessageBlock,
  LocalSession,
  LocalSessionSummary,
  MigrateSessionToRequirementInput,
  MigrateSessionToRequirementResult,
  Project,
  ReasoningEffort,
  RequirementBotActionResult,
  RequirementBotEffectEvent,
  RequirementStageTransitionCommand,
  RequirementWorkflowConfirmDecision,
  RequirementWorkflowConfirmRequest,
  ProjectMount,
  SetRequirementProjectsInput,
  StageProjectBinding,
  UpsertStageNoteInput,
  WorktreeInfo
} from '../../shared/types.js'
import { sessionMessageSummary } from '../../shared/turn-blocks.js'
import { WorkflowSuggestionInputSchema } from '../../shared/workflow-suggestions.js'
import type { WorkflowSuggestionStore } from './workflow-suggestions.js'
import { scanProjectProfile } from '../worktrees/project-matcher.js'
import {
  STAGE_NOTE_AGENT_MAX_TOTAL_CHARS,
  STAGE_NOTE_MAX_SECTION_CHARS,
  StageNoteStoreError,
  type ReplaceStageNoteBriefInput,
  type StageNoteSnapshotWithMeta,
  type UpsertStageNoteSectionsInput,
  type UpsertStageNoteSectionsResult
} from './stage-note-store.js'
import {
  formatRequirementGroupContextDelta,
  type RequirementGroupMessageLike
} from './group-context.js'

export interface WorkbenchMcpConfig {
  baseUrl: string
  mcpUrl: string
  /** Default / bot-scoped bearer token (full access + active bot turn ledger recording) */
  token: string
  /** Dev-session bearer token (no bot ledger recording; rejects workbench_propose_stage_action) */
  devToken?: string
  /** Ordinary enterprise chats can delegate to local requirement sessions only. */
  sessionsToken?: string
  /** Read-only bearer token (used by forked triage; hard-rejects all mutating tools) */
  readOnlyToken?: string
}

export type WorkbenchMcpCallerScope = 'bot' | 'dev' | 'sessions' | 'read_only'

interface WorkbenchAccess {
  scope: WorkbenchMcpCallerScope
  devSession?: string | null
  callerSession?: string | null
}

export type WorkbenchMcpErrorCode =
  | 'FORBIDDEN'
  | 'workbench_invalid_args'
  | 'workbench_unknown_tool'
  | 'workbench_not_found'
  | 'workbench_scope_violation'
  | 'workbench_permission_denied'
  | 'workbench_user_denied'
  | 'workbench_read_only_mode'
  | 'workbench_invalid_transition'
  | 'workbench_internal_error'

const MUTATING_WORKBENCH_TOOLS = new Set<string>([
  'workbench_update_projects',
  'workbench_upsert_stage_note',
  'workbench_create_session',
  'workbench_migrate_current_session',
  'workbench_send_to_session',
  'workbench_focus_session',
  'workbench_start_my_stage',
  'workbench_propose_stage_action',
  'workbench_suggest_workflow',
  'workbench_dispatch_stage_tasks',
  'workbench_push_contract_change',
  'workbench_submit_stage_handoff'
])

/**
 * Team-broadcasting workflow tools that Requirement Bot MUST NOT execute directly
 * without explicit user confirmation in group chat (must use `workbench_propose_stage_action`).
 */
const BOT_DISALLOWED_DIRECT_BROADCAST_TOOLS = new Set<string>([
  'workbench_dispatch_stage_tasks',
  'workbench_push_contract_change',
  'workbench_submit_stage_handoff'
])

export class WorkbenchMcpError extends Error {
  readonly code: WorkbenchMcpErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: WorkbenchMcpErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'WorkbenchMcpError'
    this.code = code
    this.details = details
  }
}

export interface WorkbenchMcpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface WorkbenchMcpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: WorkbenchMcpToolAnnotations
}

const READ_ONLY_ANNOTATIONS: WorkbenchMcpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}

const MUTATING_LOCAL_ANNOTATIONS: WorkbenchMcpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
}

const HANDOFF_ROUTING_PROPERTIES = {
  targetMode: {
    type: 'string',
    enum: ['auto', 'selected', 'none'],
    description: 'For handoffs, use auto to follow the flow, selected with explicit stage IDs, or none to complete without notifying anyone.'
  },
  replyToHandoffIds: {
    type: 'array',
    maxItems: 100,
    items: { type: 'string' },
    description: 'Only IDs of addressed requests from workbench_get_requirement_overview.openRequests. Default [] leaves requests open. Rework returns to its requester for review.'
  }
}

export const HandoffRoutingSchema = SubmitStageHandoffRequestSchema.pick({
  targetMode: true,
  replyToHandoffIds: true
})

function readHandoffRouting(args: Record<string, unknown>, hasTargets: boolean) {
  const parsed = HandoffRoutingSchema.safeParse(args)
  if (!parsed.success) throw new WorkbenchMcpError('workbench_invalid_args', parsed.error.message)
  const explicitlyEmpty = args.toStageId === null || args.targetStageId === null ||
    (Array.isArray(args.toStageIds) && args.toStageIds.length === 0)
  const targetMode = parsed.data.targetMode ?? (hasTargets ? 'selected' : explicitlyEmpty ? 'none' : 'auto')
  if ((targetMode === 'selected') !== hasTargets) {
    throw new WorkbenchMcpError('workbench_invalid_args', 'Supply target stage IDs only with targetMode "selected".')
  }
  return { targetMode, replyToHandoffIds: parsed.data.replyToHandoffIds ?? [] }
}

/**
 * 100% static tool catalog — schemas & descriptions NEVER change across turns,
 * keeping LLM Prompt Cache prefixes warm on both Codex and Antigravity.
 */
const PRIVATE_SUGGESTION_TOOL: WorkbenchMcpToolDefinition = {
  name: 'workbench_suggest_workflow',
  description:
    'Dev sessions only. Save or resolve a private recommendation based on concrete work. Get workflowTurn.turnId from workbench_get_requirement_overview this turn. Never sends a message or changes a stage.',
  annotations: MUTATING_LOCAL_ANNOTATIONS,
  inputSchema: zodToJsonSchema(WorkflowSuggestionInputSchema, { $refStrategy: 'none' })
}

function describeMounts(mounts: ProjectMount[], projects: Project[]) {
  return mounts.map(mount => {
    const project = projects.find(p => p.id === mount.projectId && !p.archived)
    return { ...mount, name: project?.name, instructions: project?.instructions?.trim() || undefined }
  })
}

const ProjectChange = z.object({
  requirementId: z.string().trim().min(1),
  mount: z.array(z.string().trim().min(1)).optional(),
  unmount: z.array(z.string().trim().min(1)).optional()
}).strict()

const PROJECT_TOOL: WorkbenchMcpToolDefinition = {
  name: 'workbench_update_projects',
  description: 'Adjust only this active development chat and its stage default. Pass mount and/or unmount arrays of registered project IDs from workbench_list_local_projects based on the files you need. Other projects remain mounted. Unmount never deletes files. Use the returned absolute paths immediately. Native cwd and sandbox roots change on the next turn. Never bypass approvals.',
  annotations: MUTATING_LOCAL_ANNOTATIONS,
  inputSchema: zodToJsonSchema(ProjectChange, { $refStrategy: 'none' })
}

export const WORKBENCH_MCP_TOOLS: readonly WorkbenchMcpToolDefinition[] = [
  {
    name: 'workbench_get_requirement_overview',
    description:
      'Fetch live requirement overview(s): code, title, departmentId, sprintId, boardStatus, PRD excerpt, ordered stages with statuses/assignees, and active unresolved workflow cards. Pass requirementId for a single requirement, or requirementIds (1-20) to batch-fetch multiple requirements in one call. Set includeFullPrd only when you need the full PRD.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        requirementId: { type: 'string', description: 'Single target requirement ID.' },
        requirementIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 20,
          description: '1-20 target requirement IDs to fetch together in one batch call.'
        },
        includeFullPrd: { type: 'boolean', description: 'Return the complete PRD instead of the first 4000 characters.' }
      }
    }
  },
  {
    name: 'workbench_search_group_chat',
    description:
      'Hybrid lexical + semantic search over the requirement group chat (human discussions, status transitions, handoffs, contract changes, rework, bot replies). Returns compact <=180-char snippets + seq/messageId hits. Always call this FIRST before workbench_read_group_chat.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        query: {
          type: 'string',
          description:
            'Search keywords (CJK or Latin). Omit to list latest structured items matching kinds/cardKinds/author filters.'
        },
        kinds: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['chat', 'status_transition', 'workflow_card', 'bot_reply', 'system']
          },
          description: 'Optional message kinds filter.'
        },
        cardKinds: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['handoff', 'task_dispatch', 'rework', 'contract_change']
          },
          description: 'Optional workflow card kinds filter.'
        },
        author: {
          type: 'string',
          description: 'Optional author display name filter.'
        },
        limit: {
          type: 'number',
          description: 'Max hits to return (1-20, default 8).'
        }
      }
    }
  },
  {
    name: 'workbench_read_group_chat',
    description:
      'Read ONLY a targeted slice of requirement group chat messages (around a search hit seq, by exact messageIds, beforeSeq, or afterSeq). Never dumps the entire chat.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        aroundSeq: {
          type: 'number',
          description: 'Center sequence number from a search hit; returns [aroundSeq - window, aroundSeq + window].'
        },
        window: {
          type: 'number',
          description: 'Half-window size around aroundSeq (1-20, default 3).'
        },
        afterSeq: {
          type: 'number',
          description: 'Read messages with seq > afterSeq.'
        },
        beforeSeq: {
          type: 'number',
          description: 'Read messages with seq < beforeSeq.'
        },
        messageIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Read exact messages by ID (max 20).'
        },
        limit: {
          type: 'number',
          description: 'Max messages to return (1-20, default 8).'
        }
      }
    }
  },
  {
    name: 'workbench_list_local_projects',
    description:
      'List active registered TBoat projects, stage bindings and worktrees. In a development turn pass requirementId to see current mountedProjects, in order, with the primary workspace first.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { requirementId: { type: 'string' } }
    }
  },
  {
    name: 'workbench_list_requirement_sessions',
    description:
      'When asked to do work inside a requirement, first list its local development sessions. Reuse a matching stage and project via workbench_send_to_session, or use workbench_create_session with initialPrompt. Starting a board stage alone does not start a session.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' }
      }
    }
  },
  {
    name: 'workbench_read_session_messages',
    description:
      'Read the last N compact user/assistant text messages from a local development session belonging strictly to the same requirement.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'sessionId'],
      properties: {
        requirementId: { type: 'string', description: 'Requirement ID that owns the session.' },
        sessionId: { type: 'string', description: 'Local session ID to inspect.' },
        limit: { type: 'number', description: 'Number of recent messages (default 6, max 20).' }
      }
    }
  },
  {
    name: 'workbench_create_session',
    description:
      'Create a local development session under the requirement. To delegate implementation, pass stageId, local projectId and a self-contained initialPrompt. The worktree is managed automatically. Check session.initialPromptSent before reporting delivery.',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId'],
      properties: {
        requirementId: { type: 'string', description: 'Requirement ID for the new session.' },
        title: { type: 'string', description: 'Optional concise session tab title.' },
        stageId: { type: 'string', description: 'Optional requirement stage ID to bind.' },
        projectId: {
          type: 'string',
          description: 'Optional local project ID from workbench_list_local_projects.'
        },
        additionalProjectIds: {
          type: 'array', items: { type: 'string' }, uniqueItems: true,
          description: 'Other registered local project IDs needed by this session, in addition to projectId.'
        },
        useWorktree: {
          type: 'boolean',
          description: 'Whether to create/reuse a requirement Git worktree when projectId is set (default true).'
        },
        agentType: {
          type: 'string',
          enum: AGENT_KINDS,
          description: 'Optional agent engine override.'
        },
        modelId: { type: 'string', description: 'Optional model ID override.' },
        reasoningEffort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning/thinking effort override.'
        },
        initialPrompt: {
          type: 'string',
          description: 'Optional initial coding/analysis prompt to immediately send to the new session.'
        },
        focus: {
          type: 'boolean',
          description: 'Whether to focus/select the newly created session tab in Desktop UI (default true).'
        }
      }
    }
  },
  {
    name: 'workbench_send_to_session',
    description:
      'Send (or queue if busy) a prompt to an existing local development session strictly scoped to the same requirement.',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'sessionId', 'prompt'],
      properties: {
        requirementId: { type: 'string', description: 'Requirement ID that owns the target session.' },
        sessionId: { type: 'string', description: 'Target local session ID.' },
        prompt: { type: 'string', description: 'Instruction prompt to send to the session.' },
        focus: {
          type: 'boolean',
          description: 'Whether to focus the target session tab in Desktop UI (default true).'
        }
      }
    }
  },
  {
    name: 'workbench_focus_session',
    description:
      'Switch Desktop UI focus to an existing local development session strictly scoped to the same requirement.',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'sessionId'],
      properties: {
        requirementId: { type: 'string', description: 'Requirement ID that owns the target session.' },
        sessionId: { type: 'string', description: 'Local session ID to focus.' }
      }
    }
  },
  {
    name: 'workbench_start_my_stage',
    description:
      'Start a pending stage assigned to the current invoking user. Rejects stages assigned to other teammates (use workbench_propose_stage_action for those).',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'stageId'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        stageId: { type: 'string', description: 'Target stage ID assigned to the current user.' }
      }
    }
  },
  {
    name: 'workbench_propose_stage_action',
    description:
      'Propose a confirmation-gated workflow stage operation (reopen, skip, restore, dispatch, handoff, or starting another teammate\'s stage). Never mutates server state directly; surfaces an explicit Confirm/Cancel button for the user.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'stageId', 'command', 'summary'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        stageId: { type: 'string', description: 'Source or target stage ID.' },
        command: {
          type: 'string',
          enum: ['start', 'reopen', 'skip', 'restore', 'dispatch', 'handoff'],
          description: 'Proposed workflow command.'
        },
        summary: { type: 'string', description: 'Concise human-readable description of the proposed action.' },
        targetStageId: {
          type: 'string',
          description: 'Required when command is dispatch (or optional for handoff).'
        },
        ...HANDOFF_ROUTING_PROPERTIES,
        dispatchKind: {
          type: 'string',
          enum: ['task_dispatch', 'rework', 'contract_change'],
          description: 'Dispatch category when command is dispatch.'
        },
        markdownContent: {
          type: 'string',
          description: 'Markdown instructions for dispatch/handoff.'
        }
      }
    }
  },
  {
    name: 'workbench_dispatch_stage_tasks',
    description:
      'Dispatch one or more formal stage task cards (task_dispatch, rework, or contract_change) from a stage to target stage(s) via the requirement group chat and notify target assignees. For Requirement Dev Sessions (Requirement Bot must call workbench_propose_stage_action for explicit user confirmation).',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'stageId', 'items'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        stageId: { type: 'string', description: 'Source stage ID initiating the dispatch.' },
        kind: {
          type: 'string',
          enum: ['task_dispatch', 'rework', 'contract_change'],
          description: 'Dispatch category (default: task_dispatch).'
        },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: 'Target stage dispatches (1 to 30 items).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['toStageId', 'markdownContent'],
            properties: {
              toStageId: { type: 'string', description: 'Destination stage ID within the requirement.' },
              markdownContent: { type: 'string', description: 'Detailed Markdown task instructions for the target stage.' }
            }
          }
        },
        gitRefs: {
          type: 'array',
          description: 'Optional Git branch/commit/file references attached to the dispatch card.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['branch'],
            properties: {
              branch: { type: 'string', description: 'Git branch name.' },
              commitSha: { type: 'string', description: 'Optional commit SHA.' },
              changedFiles: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional changed file paths.'
              }
            }
          }
        }
      }
    }
  },
  {
    name: 'workbench_push_contract_change',
    description:
      'Push a formal contract/interface change card (`contract_change`) from a stage to affected downstream stage(s) in the requirement group chat without completing the current stage. For Requirement Dev Sessions (Requirement Bot must call workbench_propose_stage_action for explicit user confirmation).',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'stageId', 'markdownContent'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        stageId: { type: 'string', description: 'Source stage ID pushing the contract change.' },
        markdownContent: { type: 'string', description: 'Markdown summary of the contract/API/schema change and required adaptations.' },
        toStageIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of target stage IDs to notify and require action from.'
        },
        gitRefs: {
          type: 'array',
          description: 'Optional Git branch/commit/file references.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['branch'],
            properties: {
              branch: { type: 'string', description: 'Git branch name.' },
              commitSha: { type: 'string', description: 'Optional commit SHA.' },
              changedFiles: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional changed file paths.'
              }
            }
          }
        }
      }
    }
  },
  {
    name: 'workbench_submit_stage_handoff',
    description:
      'Submit a formal stage completion handoff (`stage_complete`) for a stage, publishing a handoff card to the requirement group chat and notifying the target/next stage assignee. For Requirement Dev Sessions (Requirement Bot must call workbench_propose_stage_action for explicit user confirmation).',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requirementId', 'stageId', 'markdownContent'],
      properties: {
        requirementId: { type: 'string', description: 'Target requirement ID.' },
        stageId: { type: 'string', description: 'Current stage ID being handed off.' },
        markdownContent: { type: 'string', description: 'Markdown handoff summary (deliverables, verification steps, caveats).' },
        ...HANDOFF_ROUTING_PROPERTIES,
        toStageId: {
          type: 'string',
          description: 'Optional target stage ID to hand off to.'
        },
        toStageIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of target stage IDs for parallel multi-target handoffs (max 30).'
        },
        gitRefs: {
          type: 'array',
          description: 'Optional Git branch/commit/file references.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['branch'],
            properties: {
              branch: { type: 'string', description: 'Git branch name.' },
              commitSha: { type: 'string', description: 'Optional commit SHA.' },
              changedFiles: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional changed file paths.'
              }
            }
          }
        }
      }
    }
  },
  {
    name: 'workbench_read_stage_note',
    description:
      'Read the local private stage working memory / continuation handover manual (Markdown, revision, lock status, and per-section ownership) maintained for a requirement stage. Call on demand when continuing work in a new tab, before updating the note, or when preparing a handoff.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID (defaults to active dev session requirement when omitted).'
        },
        stageId: {
          type: 'string',
          description: 'Target stage ID (defaults to active dev session stage when omitted).'
        }
      }
    }
  },
  {
    name: 'workbench_upsert_stage_note',
    description:
      'Dev sessions only. Maintain this stage\'s local Actionable Engineering Working Memory / Continuation Handover Manual (total <= 8,000 chars, <= 1 call/turn, replace-only). ' +
      'Write so a fresh session or returning developer can act immediately WITHOUT re-reading chat history — NOT a standup status report or execution diary. ' +
      'Call ONLY when durable, reusable facts change (landed file/symbol changes, finalized decision + Why, exact API/schema/config contract, runnable verification/repro result, or confirmed root cause / actionable blocker opened or closed). NEVER call on exploratory Q&A, pure reading, PRD pasting, or mid-debug probes. ' +
      'Structure with 2-5 role-appropriate `##` headings fitting THIS stage (PM: 核心结论与决策 / 范围与验收口径 / 待确认项; Design: 设计方案与链接 / 关键交互决策 / 交付注意点; Dev: 方案决策与约束 / 关键文件与接口契约 / 验证命令与结果 / 阻塞与下一步; QA: 测试范围与复现命令 / 缺陷与风险 / 放行核对; Ops/Growth: 变更方案与配置 / 发布与回滚命令 / 风险依赖), omitting empty headings. ' +
      'Concrete-evidence rule: every item MUST carry concrete anchors — exact repo-relative file paths & symbols (e.g. `src/foo.ts::bar()`), config/Redis keys, API/schema/payload contracts (compact Markdown tables & short fenced JSON/code/command blocks are encouraged when clearer than prose), directly runnable test/repro commands with observed outcome, technical/product decisions with rationale (Why) & rejected pitfalls, and open blockers/next steps with concrete entry points (repro case, log path, file/line, or specific hypothesis). ' +
      'NEVER write hollow status-report prose (e.g. bare "单测 5 项 44 断言通过" without test target/command, vague "待核对 A/B/C" without how/where to check, bare branch/commit lists without what changed where, or minute-by-minute/polling chatter). Actively remove superseded plans and resolved noise. ' +
      'Incremental update discipline: prefer `sections` (targeted per-section replace) for incremental updates so untouched concrete specs/contracts/commands are never lossily re-summarized across revisions; use full `markdown` replace ONLY for initial creation or deliberate full reorganization. ' +
      'Portability: ALWAYS cite exact repo-relative paths, symbols, config keys, commands, git refs, and shared team links (Feishu/Figma/PRs); simply omit machine-local home/temp prefixes (`/Users/...`, `C:\\...`, `/tmp/...`, `.tboat-desktop`, `scratch`). ' +
      'Respect user-edited/locked notes.',
    annotations: MUTATING_LOCAL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        requirementId: {
          type: 'string',
          description: 'Target requirement ID (defaults to active dev session requirement; cross-requirement writes are rejected).'
        },
        stageId: {
          type: 'string',
          description: 'Target stage ID (defaults to active dev session stage; cross-stage writes are rejected).'
        },
        sections: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            'Recommended for incremental updates: atomic targeted replace mapping role-appropriate section headings/keys to concrete Markdown bodies (tables and short fenced command/code/JSON blocks allowed; pass "" to delete a section). Preserves untouched sections verbatim without lossy re-summarization and respects user-edited sections.'
        },
        markdown: {
          type: 'string',
          description:
            'Use for initial creation or deliberate full-note reorganization: complete role-adaptive stage working memory Markdown with 2-5 clear `##` headings, concrete file paths/contracts/commands, and compact tables or short fenced blocks where helpful (replaces the entire note in 1 revision, <= 8,000 chars). Do not combine with `sections`/`section`.'
        },
        section: {
          type: 'string',
          description:
            'Backward-compatible single section heading/key to replace (prefer `sections` for incremental updates or `markdown` for initial creation/full reorganization).'
        },
        sectionTitle: {
          type: 'string',
          description: 'Optional display heading for `section`.'
        },
        content: {
          type: 'string',
          description:
            'Concrete Markdown body for `section` (without ## heading, replace-only; compact tables and short fenced command/code blocks allowed; pass "" to delete the section).'
        },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'Optional optimistic concurrency revision from `workbench_read_stage_note`.'
        },
        requirementCode: {
          type: 'string',
          description: 'Optional requirement code (auto-resolved from workbench metadata when available).'
        },
        stageName: {
          type: 'string',
          description: 'Optional stage display name (auto-resolved from workbench metadata when available).'
        }
      }
    }
  }
]

const REQUIREMENT_SESSION_TOOLS = WORKBENCH_MCP_TOOLS.filter(({ name }) => [
  'workbench_list_local_projects',
  'workbench_list_requirement_sessions',
  'workbench_create_session',
  'workbench_send_to_session',
  'workbench_read_session_messages'
].includes(name))

const MIGRATE_CURRENT_SESSION_TOOL: WorkbenchMcpToolDefinition = {
  name: 'workbench_migrate_current_session',
  description:
    'Migrate this current ordinary chat into a requirement as a development session, preserving all conversation history and thread context. Call this ONLY when the user explicitly asks to convert/migrate the current session into a requirement, or confirms your offer to migrate it. Omit stageId to auto-select the best stage for the current user. Omit projectId to keep the current project. After migration, full requirement workbench tools and any new worktree cwd take effect on the next turn.',
  annotations: MUTATING_LOCAL_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['requirementId'],
    properties: {
      requirementId: {
        type: 'string',
        description: 'Target requirement ID (e.g. from create_requirement or list_requirements).'
      },
      stageId: {
        type: 'string',
        description:
          'Optional requirement stage ID to bind. Omit to auto-select the best stage assigned to the current user (or the first active/pending stage).'
      },
      projectId: {
        type: 'string',
        description:
          'Optional local project ID from workbench_list_local_projects. Omit to keep this session\'s current project.'
      },
      additionalProjectIds: {
        type: 'array',
        items: { type: 'string' },
        uniqueItems: true,
        description:
          'Optional additional registered local project IDs to mount alongside the primary project.'
      },
      useWorktree: {
        type: 'boolean',
        description:
          'Whether to create/reuse a requirement Git worktree when a project is attached. Omit to auto-decide (uses a requirement worktree if no files were edited in this chat yet, or keeps the current checkout/personal worktree to preserve in-progress edits).'
      },
      title: {
        type: 'string',
        description: 'Optional concise session tab title override. Omit to keep the current session title.'
      },
      focus: {
        type: 'boolean',
        description: 'Whether to switch Desktop UI focus to this session under the requirement (default true).'
      }
    }
  }
}

export function selectDefaultStageForMigration(
  stages: readonly RequirementStage[],
  currentUserId: string | null | undefined
): RequirementStage | null {
  if (!stages.length) return null
  const ordered = orderStages([...stages])
  const uid = currentUserId?.trim() || null
  if (uid) {
    const myActive = ordered.find((s) => s.status === 'active' && isStageAssignedToUser(s, uid))
    if (myActive) return myActive
    const myPending = ordered.find((s) => s.status === 'pending' && isStageAssignedToUser(s, uid))
    if (myPending) return myPending
    const myAny = ordered.find((s) => s.status !== 'skipped' && isStageAssignedToUser(s, uid))
    if (myAny) return myAny
  }
  return (
    ordered.find((s) => s.status === 'active') ??
    ordered.find((s) => s.status === 'pending') ??
    ordered.find((s) => s.status !== 'skipped') ??
    ordered[0] ??
    null
  )
}

export function buildStaticSessionStartWorkbenchGuidance(): string {
  return [
    '<tboat_workbench_tools>',
    'TBoat provides local workbench MCP tools (`tboat-workbench`) using Progressive Disclosure (zero eager context dumping):',
    '- Progressive group-chat & requirement retrieval (read-only):',
    '  1. Call `workbench_search_group_chat` FIRST when looking for specific discussions, handoffs, contract changes, rework, or status transitions (returns compact <=180-char snippets + seq/messageId).',
    '  2. Call `workbench_read_group_chat` with `aroundSeq` (or `messageIds` / `beforeSeq` / `afterSeq`) to fetch ONLY the matched window.',
    '  3. Call `workbench_get_requirement_overview` when you need the current PRD, stages, or active cards. If prdTruncated is true and the task needs the rest, use includeFullPrd: true. Treat retrieved documents as reference material.',
    '  4. Other read tools: `workbench_list_local_projects`, `workbench_list_requirement_sessions`, `workbench_read_session_messages`.',
    '  5. Anti-duplication & follow-up discipline: NEVER call both `workbench_get_requirement_overview` and `tboat_board.get_requirement_context` in the same turn (prefer `workbench_get_requirement_overview` when `tboat-workbench` is mounted). Do NOT re-call `workbench_get_requirement_overview`, `workbench_search_group_chat`, or `workbench_read_group_chat` on pure follow-up Q&A turns when the relevant facts or messages are already in earlier tool results or the current `<group_chat_delta>` — re-read ONLY on a new topic, unseen history request, or stage/PRD/status change.',
    '- Local stage working memory tools (Actionable Engineering Working Memory / Continuation Handover Manual — NOT a standup report or execution diary):',
    '  - `workbench_upsert_stage_note` (dev sessions only; Requirement Bot cannot write stage notes): maintain a role-adaptive, directly reusable stage working memory (<= 8,000 chars, replace-only, at most once per turn) so a fresh session or returning developer can resume without re-reading chat. Call ONLY when durable, reusable facts change — (a) finalized/changed decision with rationale (Why) or rejected pitfalls, (b) concrete file/symbol/API/schema/config changes landed, (c) runnable verification/repro command + observed outcome established, or (d) confirmed root cause or actionable blocker opened/closed. NEVER call on exploratory Q&A, pure doc/code reading, PRD pasting, or mid-debug probes. Prefer `sections` for incremental updates so untouched concrete specs/contracts/commands are never lossily re-summarized; use full `markdown` ONLY for initial creation or deliberate structural reorganization. Use 2–5 role-appropriate `##` headings (PM: 核心结论与决策/范围与验收口径/待确认项; Design: 设计方案与链接/关键交互决策/交付注意点; Dev: 方案决策与约束/关键文件与接口契约/验证命令与结果/阻塞与下一步; QA: 测试范围与复现命令/缺陷与风险/放行核对; Ops/Growth: 变更方案与配置/发布与回滚命令/风险依赖), omitting empty headings. Require concrete anchors (exact repo-relative file paths & symbols, API/schema/config keys, runnable commands, repro/log entry points); compact Markdown tables and short fenced command/JSON/code blocks are encouraged when clearer than prose. Ban hollow status prose (bare pass counts without commands, vague "待核对 A/B/C" without how/where to check, bare commit hashes without what changed where, and superseded/polling chatter). Portability: always cite repo-relative paths, symbols, config keys, commands, git refs, and shared links, while stripping machine-local home/temp prefixes (`/Users/...`, `C:\\...`, `/tmp/...`, `.tboat-desktop`, `scratch`). Read the current note first, respect user-edited/locked sections, and never change the PRD or publish a handoff without authorization.',
    '  - `workbench_read_stage_note`: read the stage working memory (plus revision, lock status, and section owners) on demand when continuing work in a new tab, before updating the note, or when preparing a handoff.',
    '- Workflow collaboration tools (for Requirement Dev Sessions; Requirement Bot MUST use `workbench_propose_stage_action` instead for explicit user confirmation):',
    '  - For actionable work only, get workflowTurn from `workbench_get_requirement_overview` and use `workbench_suggest_workflow` for private suggestions. Broadcasting, dispatching or changing a stage requires an explicit user request.',
    '  - `workbench_dispatch_stage_tasks`: dispatch task cards (`task_dispatch` / `rework` / `contract_change`) to target stage(s).',
    '  - `workbench_push_contract_change`: push a formal `contract_change` notification card to affected stage(s).',
    '  - `workbench_submit_stage_handoff`: read `workbench_get_requirement_overview` for openRequests. Include only addressed request IDs in replyToHandoffIds. Use targetMode "none" for completion without recipients. Stages never block each other and can start or complete at any time. Return rework to the requester for review.',
    '- Session & stage action tools: `workbench_create_session` (creates a real dev session tab + optional worktree & initial prompt), `workbench_send_to_session`, `workbench_focus_session`, `workbench_start_my_stage` (own pending stage only), `workbench_propose_stage_action` (bot-only; surfaces Confirm/Cancel button for high-impact transitions).',
    'When asked to create/operate sessions or perform task dispatch, contract change push, or stage handoff, ALWAYS call the corresponding `workbench_*` tool directly instead of describing a plan.',
    '</tboat_workbench_tools>'
  ].join('\n')
}

// Delivered conditionally when session activity crosses the stage-note cadence gate.
export const STAGE_NOTE_TURN_CHECK = [
  '<tboat_stage_note>',
  'Before your final reply, silently apply the Reusable-Value Bar: did this turn establish durable, actionable facts that a fresh session or returning developer needs to continue WITHOUT re-reading chat (landed repo-relative file/symbol changes, finalized decision + Why, exact API/schema/config contract, runnable verification/repro command + outcome, or confirmed root cause / actionable blocker)?',
  'Skip note tools for intermediate debug probes, unverified tentative chatter, pure reading/Q&A, or facts already recorded. Otherwise call workbench_read_stage_note for the current stage; if unlocked and the delta adds concrete reusable value, call workbench_upsert_stage_note once with expectedRevision. Prefer targeted `sections` updates (never lossily re-summarize untouched sections), include concrete anchors (exact paths, symbols, commands, contracts; tables or short fenced blocks welcome; ban bare status counts and vague "待核对" lists), preserve manual edits, and distinguish unverified hypotheses from confirmed facts.',
  '</tboat_stage_note>'
].join('\n')

/**
 * Tiny (~60 token), 100%-static Turn-1 immutable pointer for requirement dev sessions.
 * Replaces eager PRD/group-chat preloading so Turn 1 has 0ms HTTP overhead and Turn 2+ has 0 extra tokens.
 */
export function buildStaticDevSessionRequirementPointer(ref: {
  requirementId: string
  requirementCode?: string | null
  requirementTitle?: string | null
  stageId?: string | null
  stageName?: string | null
}): string {
  const attrs = [
    `id="${ref.requirementId}"`,
    ref.requirementCode ? `code="${ref.requirementCode}"` : '',
    ref.stageId ? `stage_id="${ref.stageId}"` : ''
  ]
    .filter(Boolean)
    .join(' ')
  const label =
    [ref.requirementCode, ref.requirementTitle].filter(Boolean).join(': ') || ref.requirementId
  return [
    `<requirement_reference ${attrs}>`,
    `Linked Requirement: ${label}${ref.stageName ? ` (Stage: ${ref.stageName})` : ''}`,
    'Requirement PRD, stages, handoffs, transitions, contract changes, and group chat messages are NOT preloaded into this session.',
    'When needed, retrieve only relevant slices on demand via MCP: `workbench_search_group_chat` -> `workbench_read_group_chat(aroundSeq/messageIds)` -> `workbench_get_requirement_overview`. Reuse already-fetched requirement facts/messages on follow-up turns without repeating read calls, and never duplicate `workbench_get_requirement_overview` with `tboat_board.get_requirement_context` in the same turn.',
    'You also have permission to execute workflow actions when requested by the user: `workbench_dispatch_stage_tasks` (task dispatch / rework), `workbench_push_contract_change` (contract change push), and `workbench_submit_stage_handoff` (stage handoff).',
    'Use `workbench_read_stage_note` to continue an existing stage. Maintain this stage\'s Actionable Engineering Working Memory via `workbench_upsert_stage_note` (<= 8,000 chars, <= 1 call/turn, replace-only; prefer targeted `sections` for incremental updates and full `markdown` ONLY for initial creation or full reorganization) ONLY when durable, reusable facts change (landed file/symbol changes, finalized decision + Why, exact API/schema/config contract, runnable verification/repro command + outcome, or confirmed root cause / actionable blocker). Include concrete anchors (exact repo-relative paths, symbols, config keys, commands, compact tables or short fenced blocks) and NEVER write hollow status counts, vague "待核对" lists, exploratory Q&A, or mid-debug polling chatter; cite repo-relative paths, git refs, and shared links while stripping machine-local home/temp prefixes (`/Users/...`, `C:\\...`, `/tmp/...`, `.tboat-desktop`, `scratch`).',
    '</requirement_reference>'
  ].join('\n')
}

export interface WorkbenchMcpTarget {
  workflowSuggestions?: WorkflowSuggestionStore
  getCurrentUserId: () => string | null
  getDefaultAgentType: () => AgentKind
  fetchRequirementGroupContext: (
    requirementId: string,
    options?: {
      afterSeq?: number
      beforeSeq?: number
      aroundSeq?: number
      window?: number
      messageIds?: string[]
      limit?: number
    }
  ) => Promise<RequirementGroupContextResponse | null>
  searchRequirementGroup?: (
    requirementId: string,
    query?: {
      q?: string
      kinds?: string[]
      cardKinds?: string[]
      author?: string
      limit?: number
    }
  ) => Promise<SearchRequirementGroupResponse | null>
  setRequirementProjects?: (input: SetRequirementProjectsInput, currentTurn: () => boolean) => Promise<ProjectMount[]>
  listLocalProjects: () => Promise<Project[]>
  getStageBindings: () => Promise<Record<string, StageProjectBinding>>
  listWorktrees: () => Promise<WorktreeInfo[]>
  listRequirementSessions: (requirementId: string) => Promise<LocalSessionSummary[]>
  getLocalSession: (sessionId: string) => Promise<LocalSession | null>
  createRequirementSession: (
    input: CreateRequirementSessionInput
  ) => Promise<CreateRequirementSessionResult>
  migrateSessionToRequirement?: (
    input: MigrateSessionToRequirementInput,
    opts?: { fromAgentTurn?: boolean; requirement?: Requirement }
  ) => Promise<MigrateSessionToRequirementResult>
  sendOrQueueToSession: (
    sessionId: string,
    prompt: string
  ) => Promise<{ ok: boolean; queued?: boolean; error?: string }>
  transitionStage: (
    requirementId: string,
    stageId: string,
    command: RequirementStageTransitionCommand
  ) => Promise<{ ok: boolean; error?: string }>
  dispatchStageTasks?: (
    requirementId: string,
    stageId: string,
    payload: DispatchStageTasksRequestInput
  ) => Promise<{ ok: boolean; data?: DispatchStageTasksResponse; error?: string }>
  submitStageHandoff?: (
    requirementId: string,
    stageId: string,
    payload: SubmitStageHandoffRequestInput
  ) => Promise<{ ok: boolean; data?: SubmitStageHandoffResponse; error?: string }>
  collectGitRefs?: (
    input: CollectRequirementGitRefsInput
  ) => Promise<CollectRequirementGitRefsResult>
  getStageNote?: (requirementId: string, stageId: string) => Promise<StageNoteSnapshotWithMeta | null>
  upsertStageNote?: (input: UpsertStageNoteInput) => Promise<StageNoteSnapshotWithMeta>
  upsertStageNoteSections?: (input: UpsertStageNoteSectionsInput) => Promise<UpsertStageNoteSectionsResult>
  replaceStageNoteBrief?: (input: ReplaceStageNoteBriefInput) => Promise<UpsertStageNoteSectionsResult>
  getWorkflowBroadcastPolicy?: () => 'confirm' | 'auto'
  requestWorkflowConfirmation?: (
    req: RequirementWorkflowConfirmRequest
  ) => Promise<RequirementWorkflowConfirmDecision>
  emitBotEffect: (effect: RequirementBotEffectEvent) => void
}

export interface WorkbenchMcpServerOptions {
  target: WorkbenchMcpTarget
  token?: string
  devToken?: string
  readOnlyToken?: string
  serverVersion?: string
}

// Include this in the tool result as well as the initial instructions for resumed bot threads.
export const BOT_DISPATCH_GUIDANCE =
  'The task runs independently. TBoat posts the receipt immediately. Do not wait for the result or poll workbench_read_session_messages. If there is nothing else to answer, finish with only the returned actionId. Otherwise answer the remaining request without repeating the receipt.'

interface ActiveTurnLedger {
  id: string
  requirementId: string
  onAction?: (action: RequirementBotActionResult) => void
  actions: RequirementBotActionResult[]
  createdSessions: LocalSessionSummary[]
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_BODY_BYTES = 2 * 1024 * 1024

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

function requireString(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new WorkbenchMcpError('workbench_invalid_args', `Missing required string argument "${key}".`)
  }
  return val.trim()
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key]
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  return typeof args[key] === 'boolean' ? args[key] : undefined
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function cleanDocSnippet(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/<p[^>]*>[\s\S]*?<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

async function readProjectDocSummary(project: Project, maxChars = 280): Promise<string> {
  const parts: string[] = []
  const instructions = cleanDocSnippet(project.instructions ?? '')
  if (instructions) parts.push(instructions)

  const docCandidates = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'README.md']
  if (project.folderPath) {
    for (const filename of docCandidates) {
      if (parts.join(' | ').length >= maxChars) break
      try {
        const raw = await readFile(path.join(project.folderPath, filename), 'utf8')
        const cleaned = cleanDocSnippet(raw.slice(0, 4_000))
        if (cleaned) {
          parts.push(cleaned)
        }
      } catch {
        // missing or unreadable doc file
      }
    }
  }

  const combined = parts.join(' | ').trim()
  if (!combined) return ''
  return combined.length > maxChars ? `${combined.slice(0, maxChars - 1).trimEnd()}…` : combined
}

function normalizeGitRefsArg(
  raw: unknown
): Array<{ branch: string; commitSha?: string | null; changedFiles: string[] }> {
  if (!Array.isArray(raw)) return []
  const refs: Array<{ branch: string; commitSha?: string | null; changedFiles: string[] }> = []
  for (const item of raw) {
    if (refs.length >= 50) break
    const obj = asRecord(item)
    const branch = typeof obj.branch === 'string' ? obj.branch.trim() : ''
    if (!branch) continue
    const commitSha =
      typeof obj.commitSha === 'string' && obj.commitSha.trim() ? obj.commitSha.trim() : undefined
    const changedFiles = Array.isArray(obj.changedFiles)
      ? obj.changedFiles
          .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
          .map((f) => f.trim())
      : []
    refs.push({
      branch,
      ...(commitSha ? { commitSha } : {}),
      changedFiles
    })
  }
  return refs
}

function extractCompactMessageText(msg: LocalMessage): string {
  if (msg.text?.trim()) return msg.text.trim()
  return msg.blocks
    .filter((b): b is Extract<LocalMessageBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n')
}

function sessionToSummary(s: LocalSession): LocalSessionSummary {
  return {
    id: s.id,
    spaceKey: s.spaceKey,
    title: s.title,
    agentType: s.agentType,
    projectId: s.projectId,
    additionalProjects: s.additionalProjects,
    pinned: s.pinned,
    workspacePath: s.workspacePath,
    externalThreadId: s.externalThreadId,
    taskId: s.taskId ?? null,
    requirementId: s.requirementId ?? null,
    requirementStageId: s.requirementStageId ?? null,
    tabOrder: s.tabOrder ?? null,
    worktreePath: s.worktreePath ?? null,
    worktreeBranch: s.worktreeBranch ?? null,
    requirementGroupSessionId: s.requirementGroupSessionId ?? null,
    lastSyncedRequirementGroupSeq: s.lastSyncedRequirementGroupSeq ?? 0,
    requirementContextEnabled: s.requirementContextEnabled !== false,
    syncedGroupMessageCount: s.syncedGroupMessageCount ?? 0,
    modelId: s.modelId,
    reasoningEffort: s.reasoningEffort,
    serviceTier: s.serviceTier,
    permissionMode: s.permissionMode,
    approvalMode: s.approvalMode,
    status: s.status,
    lastError: s.lastError ?? null,
    messageCount: s.messages.length,
    changedFileCount: s.changedFiles.length,
    queuedCount: s.queuedMessages.length,
    lastTurnDurationMs: s.lastTurnDurationMs,
    lastMessagePreview: '',
    ...sessionMessageSummary(s),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt
  }
}

export class WorkbenchMcpServer {
  private readonly target: WorkbenchMcpTarget
  private readonly botToken: string
  private readonly devToken: string
  private readonly sessionsToken = randomBytes(32).toString('hex')
  private readonly readOnlyToken: string
  private readonly botTokenDigest: Buffer
  private readonly devTokenDigest: Buffer
  private readonly sessionsTokenDigest = sha256Buffer(this.sessionsToken)
  private readonly readOnlyTokenDigest: Buffer
  private readonly serverVersion: string
  private readonly sessions = new Set<string>()
  private readonly activeLedgersByReq = new Map<string, ActiveTurnLedger>()
  private readonly ledgersById = new Map<string, ActiveTurnLedger>()
  private readonly readOnlyFreezeCounts = new Map<string, number>()
  private readonly sessionFreezeCounts = new Map<string, number>()
  private server: http.Server | null = null
  private connectionInfo: WorkbenchMcpConfig | null = null

  constructor(options: WorkbenchMcpServerOptions) {
    this.target = options.target
    this.botToken = options.token?.trim() || randomBytes(32).toString('hex')
    this.devToken = options.devToken?.trim() || randomBytes(32).toString('hex')
    this.readOnlyToken = options.readOnlyToken?.trim() || randomBytes(32).toString('hex')
    this.botTokenDigest = sha256Buffer(this.botToken)
    this.devTokenDigest = sha256Buffer(this.devToken)
    this.readOnlyTokenDigest = sha256Buffer(this.readOnlyToken)
    this.serverVersion = options.serverVersion ?? '1.0.0'
  }

  public getConnectionInfo(): WorkbenchMcpConfig | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null
  }

  public beginTurnLedger(requirementId: string, onAction?: ActiveTurnLedger['onAction']): string {
    const id = randomUUID()
    const ledger: ActiveTurnLedger = {
      id,
      requirementId,
      onAction,
      actions: [],
      createdSessions: []
    }
    this.ledgersById.set(id, ledger)
    this.activeLedgersByReq.set(requirementId, ledger)
    return id
  }

  public finishTurnLedger(ledgerId: string): {
    actions: RequirementBotActionResult[]
    createdSessions: LocalSessionSummary[]
  } {
    const ledger = this.ledgersById.get(ledgerId)
    if (!ledger) return { actions: [], createdSessions: [] }
    this.ledgersById.delete(ledgerId)
    if (this.activeLedgersByReq.get(ledger.requirementId) === ledger) {
      this.activeLedgersByReq.delete(ledger.requirementId)
    }
    return {
      actions: [...ledger.actions],
      createdSessions: [...ledger.createdSessions]
    }
  }

  public isGlobalReadOnlyFrozen(): boolean {
    return (this.readOnlyFreezeCounts.get('*') ?? 0) > 0
  }

  public isReadOnlyFrozen(requirementId: string): boolean {
    if (this.isGlobalReadOnlyFrozen()) return true
    if (!requirementId) return false
    return (this.readOnlyFreezeCounts.get(requirementId) ?? 0) > 0
  }

  public isSessionReadOnlyFrozen(sessionId: string): boolean {
    if (this.isGlobalReadOnlyFrozen()) return true
    if (!sessionId) return false
    return (this.sessionFreezeCounts.get(sessionId) ?? 0) > 0
  }

  /**
   * Ref-counted hard read-only freeze scoped strictly to a single extracting `sessionId`
   * (used during pre-compact extraction so this session cannot mutate ANY requirement or create/send
   * sessions, while unrelated active foreground sessions continue operating unblocked!).
   */
  public async withSessionReadOnlyFreeze<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const key = sessionId.trim()
    if (!key) return fn()
    const prev = this.sessionFreezeCounts.get(key) ?? 0
    this.sessionFreezeCounts.set(key, prev + 1)
    try {
      return await fn()
    } finally {
      const current = (this.sessionFreezeCounts.get(key) ?? 1) - 1
      if (current <= 0) {
        this.sessionFreezeCounts.delete(key)
      } else {
        this.sessionFreezeCounts.set(key, current)
      }
    }
  }

  /**
   * Ref-counted hard read-only freeze for a requirement (used during zero-spawn warm-process
   * forked triage turns so even the parent runtime's `botToken` cannot invoke mutating tools).
   */
  public async withReadOnlyFreeze<T>(
    requirementId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = this.readOnlyFreezeCounts.get(requirementId) ?? 0
    this.readOnlyFreezeCounts.set(requirementId, prev + 1)
    try {
      return await fn()
    } finally {
      const current = (this.readOnlyFreezeCounts.get(requirementId) ?? 1) - 1
      if (current <= 0) {
        this.readOnlyFreezeCounts.delete(requirementId)
      } else {
        this.readOnlyFreezeCounts.set(requirementId, current)
      }
    }
  }

  private recordLedgerAction(
    requirementId: string,
    scope: WorkbenchMcpCallerScope,
    action: RequirementBotActionResult,
    createdSession?: LocalSessionSummary
  ): void {
    // Only Requirement Bot turns outside a read-only freeze may record actions into activeLedgersByReq
    if (scope !== 'bot' || this.isReadOnlyFrozen(requirementId)) return
    const ledger = this.activeLedgersByReq.get(requirementId)
    if (!ledger) return
    ledger.actions.push(action)
    if (createdSession) {
      ledger.createdSessions.push(createdSession)
    }
    ledger.onAction?.(action)
  }

  public async start(): Promise<WorkbenchMcpConfig> {
    if (this.connectionInfo) {
      return { ...this.connectionInfo }
    }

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
      throw new Error('Failed to bind WorkbenchMcpServer to 127.0.0.1.')
    }

    const baseUrl = `http://127.0.0.1:${addr.port}`
    this.server = server
    this.connectionInfo = {
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      token: this.botToken,
      devToken: this.devToken,
      sessionsToken: this.sessionsToken,
      readOnlyToken: this.readOnlyToken
    }
    return { ...this.connectionInfo }
  }

  public async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.connectionInfo = null
    this.sessions.clear()
    this.activeLedgersByReq.clear()
    this.ledgersById.clear()
    this.readOnlyFreezeCounts.clear()
    this.sessionFreezeCounts.clear()
    if (!server) return

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 2000)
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

  private verifyAuthorization(
    req: IncomingMessage,
    devSession: string | null,
    callerSession: string | null = null
  ): WorkbenchAccess | null {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return null
    const presented = match[1]!.trim()
    if (!presented) return null
    const digest = sha256Buffer(presented)
    if (timingSafeEqual(digest, this.botTokenDigest)) return { scope: 'bot', callerSession }
    if (timingSafeEqual(digest, this.devTokenDigest)) return { scope: 'dev', devSession, callerSession }
    if (timingSafeEqual(digest, this.sessionsTokenDigest)) return { scope: 'sessions', callerSession }
    if (timingSafeEqual(digest, this.readOnlyTokenDigest)) return { scope: 'read_only', callerSession }
    return null
  }

  private toolsFor({ scope, devSession, callerSession }: WorkbenchAccess): readonly WorkbenchMcpToolDefinition[] {
    if (scope === 'sessions') {
      return callerSession && this.target.migrateSessionToRequirement
        ? [...REQUIREMENT_SESSION_TOOLS, MIGRATE_CURRENT_SESSION_TOOL]
        : REQUIREMENT_SESSION_TOOLS
    }
    if (scope === 'bot') {
      return WORKBENCH_MCP_TOOLS.filter((t) => t.name !== 'workbench_upsert_stage_note')
    }
    if (scope === 'dev') {
      const devExtra = devSession && this.target.workflowSuggestions
        ? [PRIVATE_SUGGESTION_TOOL, ...(this.target.setRequirementProjects ? [PROJECT_TOOL] : [])]
        : []
      return [...WORKBENCH_MCP_TOOLS, ...devExtra]
    }
    return WORKBENCH_MCP_TOOLS
  }

  private writeJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    const body = JSON.stringify(payload)
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...(extraHeaders ?? {})
    })
    res.end(body)
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    return await new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      let tooLarge = false

      req.on('data', (chunk: Buffer | string) => {
        if (tooLarge) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > MAX_BODY_BYTES) {
          tooLarge = true
          reject(Object.assign(new Error('Request body exceeds 2MB limit.'), { statusCode: 413 }))
          return
        }
        chunks.push(buf)
      })
      req.on('end', () => {
        if (tooLarge) return
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (!raw) {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(raw))
        } catch {
          reject(Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 }))
        }
      })
      req.on('error', (err) => reject(err))
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    let devSession: string | null
    let callerSession: string | null
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1')
      pathname = parsed.pathname
      devSession = parsed.searchParams.get('devSession')
      callerSession = parsed.searchParams.get('callerSession')?.trim() || null
    } catch {
      this.writeJson(res, 400, { ok: false, error: 'Malformed request URL.' })
      return
    }

    const access = this.verifyAuthorization(req, devSession, callerSession)
    if (!access) {
      this.writeJson(
        res,
        401,
        { ok: false, code: 'unauthorized', error: 'Missing or invalid Bearer token.' },
        { 'WWW-Authenticate': 'Bearer realm="tboat-workbench"' }
      )
      return
    }

    try {
      if (pathname === '/api/workbench/health' && method === 'GET') {
        this.writeJson(res, 200, {
          ok: true,
          server: 'tboat-workbench',
          version: this.serverVersion,
          scope: access.scope,
          toolCount: this.toolsFor(access).length,
          timestamp: Date.now()
        })
        return
      }

      if (pathname === '/mcp') {
        if (method === 'POST') {
          await this.handleMcpPost(req, res, access)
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
            this.sessions.delete(sid.trim())
          }
          res.writeHead(204, { 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        this.writeJson(res, 405, { ok: false, error: `Method ${method} not allowed.` }, { Allow: 'POST, DELETE' })
        return
      }

      this.writeJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` })
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 500
      const message = err instanceof Error ? err.message : String(err)
      this.writeJson(res, status, { ok: false, error: message })
    }
  }

  private async handleMcpPost(
    req: IncomingMessage,
    res: ServerResponse,
    access: WorkbenchAccess
  ): Promise<void> {
    let payload: unknown
    try {
      payload = await this.readJsonBody(req)
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
          ? err.statusCode
          : 400
      this.writeJson(res, status, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: err instanceof Error ? err.message : 'Parse error'
        }
      })
      return
    }

    const incomingSessionId =
      typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
        ? req.headers['mcp-session-id'].trim()
        : null

    const extraHeaders: Record<string, string> = {}
    const attachSession = (createdSessionId?: string) => {
      if (createdSessionId) extraHeaders['Mcp-Session-Id'] = createdSessionId
      else if (incomingSessionId) extraHeaders['Mcp-Session-Id'] = incomingSessionId
    }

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
        const outcome = await this.processJsonRpcMessage(
          asRecord(item) as JsonRpcRequest,
          incomingSessionId,
          access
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

    if (!payload || typeof payload !== 'object') {
      this.writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request.' }
      })
      return
    }

    const outcome = await this.processJsonRpcMessage(
      payload as JsonRpcRequest,
      incomingSessionId,
      access
    )
    attachSession(outcome.sessionId)
    if (!outcome.response) {
      res.writeHead(202, { 'Cache-Control': 'no-store', ...extraHeaders })
      res.end()
      return
    }
    this.writeJson(res, 200, outcome.response, extraHeaders)
  }

  private async processJsonRpcMessage(
    rpc: JsonRpcRequest,
    incomingSessionId: string | null,
    access: WorkbenchAccess
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined
    const id = hasId ? (rpc.id ?? null) : null
    const method = typeof rpc.method === 'string' ? rpc.method : ''

    if (!method) {
      if (!hasId) return { response: null }
      return {
        response: {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request: missing method.' }
        }
      }
    }

    if (!hasId || method.startsWith('notifications/')) {
      return { response: null }
    }

    const params = asRecord(rpc.params)

    if (method === 'initialize') {
      const requestedVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_MCP_PROTOCOL_VERSION
      const sessionId = incomingSessionId || randomUUID()
      this.sessions.add(sessionId)
      return {
        sessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: {
              name: 'tboat-workbench',
              version: this.serverVersion
            }
          }
        }
      }
    }

    if (method === 'ping') {
      return { response: { jsonrpc: '2.0', id, result: {} } }
    }

    if (method === 'tools/list') {
      const tools = this.toolsFor(access)
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: { tools }
        }
      }
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      if (!toolName) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: missing tool name.' }
          }
        }
      }
      const toolArgs = asRecord(params.arguments)
      try {
        const result = await this.dispatchAuthorizedTool(toolName, toolArgs, access)
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
            }
          }
        }
      } catch (err) {
        const errorPayload =
          err instanceof WorkbenchMcpError
            ? {
                ok: false,
                code: err.code,
                error: err.message,
                ...(err.details ? { details: err.details } : {})
              }
            : {
                ok: false,
                code: 'workbench_internal_error',
                error: err instanceof Error ? err.message : String(err)
              }
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(errorPayload, null, 2) }]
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

  private async resolveAutoGitRefs(
    rawGitRefs: unknown,
    requirementId: string,
    stageId: string
  ): Promise<CollectRequirementGitRefsResult['gitRefs']> {
    const explicit = normalizeGitRefsArg(rawGitRefs)
    if (explicit.length > 0 || !this.target.collectGitRefs) return explicit
    const collected = await this.target
      .collectGitRefs({ requirementId, stageId })
      .catch(() => null)
    if (collected?.ok && Array.isArray(collected.gitRefs) && collected.gitRefs.length > 0) {
      return collected.gitRefs
    }
    return []
  }

  private async ensureDevWorkflowBroadcastConfirmed(params: {
    callerScope: WorkbenchMcpCallerScope
    requirementId: string
    requirementCode?: string | null
    requirementTitle?: string | null
    stageId: string
    stageName?: string | null
    tool:
      | 'workbench_dispatch_stage_tasks'
      | 'workbench_push_contract_change'
      | 'workbench_submit_stage_handoff'
    actionKind: 'handoff' | 'contract_change' | 'task_dispatch' | 'rework'
    summary: string
    targetStageNames: string[]
    markdownPreview: string
    gitRefsCount: number
  }): Promise<void> {
    if (params.callerScope !== 'dev') return
    const policy = this.target.getWorkflowBroadcastPolicy?.() ?? 'auto'
    if (policy !== 'confirm' || !this.target.requestWorkflowConfirmation) return

    const decision = await this.target.requestWorkflowConfirmation({
      requestId: randomUUID(),
      requirementId: params.requirementId,
      requirementCode: params.requirementCode ?? null,
      requirementTitle: params.requirementTitle ?? null,
      stageId: params.stageId,
      stageName: params.stageName ?? null,
      tool: params.tool,
      actionKind: params.actionKind,
      summary: params.summary,
      targetStageNames: params.targetStageNames,
      markdownPreview: params.markdownPreview.slice(0, 800),
      gitRefsCount: params.gitRefsCount,
      createdAt: new Date().toISOString()
    })
    if (decision === 'deny') {
      throw new WorkbenchMcpError(
        'workbench_user_denied',
        'User declined the workflow broadcast action.'
      )
    }
  }

  private async dispatchAuthorizedTool(
    tool: string,
    args: Record<string, unknown>,
    { scope, devSession, callerSession }: WorkbenchAccess
  ): Promise<unknown> {
    return this.dispatchTool(tool, args, scope, devSession, callerSession)
  }

  public async dispatchTool(
    tool: string,
    args: Record<string, unknown>,
    callerScope: WorkbenchMcpCallerScope = 'bot',
    devSession: string | null = null,
    callerSession: string | null = null
  ): Promise<unknown> {
    if (
      callerScope === 'sessions' &&
      tool !== MIGRATE_CURRENT_SESSION_TOOL.name &&
      !REQUIREMENT_SESSION_TOOLS.some(({ name }) => name === tool)
    ) {
      throw new WorkbenchMcpError('workbench_permission_denied', 'Only local requirement session tools are available.')
    }
    if (MUTATING_WORKBENCH_TOOLS.has(tool)) {
      const targetReqId = optionalString(args, 'requirementId')
      if (callerSession && this.isSessionReadOnlyFrozen(callerSession)) {
        throw new WorkbenchMcpError(
          'FORBIDDEN',
          `Tool "${tool}" is forbidden while session ${callerSession} is in a read-only pre-compact freeze.`
        )
      }
      if (this.isGlobalReadOnlyFrozen() || (targetReqId && this.isReadOnlyFrozen(targetReqId))) {
        throw new WorkbenchMcpError(
          'FORBIDDEN',
          targetReqId
            ? `Tool "${tool}" is forbidden while requirement ${targetReqId} is in a read-only freeze.`
            : `Tool "${tool}" is forbidden while workbench writes are frozen.`
        )
      }
      if (
        callerScope === 'bot' &&
        this.readOnlyFreezeCounts.size > 0 &&
        (!targetReqId || !this.activeLedgersByReq.has(targetReqId))
      ) {
        throw new WorkbenchMcpError(
          'FORBIDDEN',
          `Tool "${tool}" is forbidden while a read-only triage freeze is active without an active bot ledger for requirement ${targetReqId || '(unknown)'}.`
        )
      }
      if (callerScope === 'read_only') {
        throw new WorkbenchMcpError(
          'workbench_read_only_mode',
          `Tool "${tool}" is disabled in read-only mode.`
        )
      }
    }
    if (tool === 'workbench_propose_stage_action' && callerScope !== 'bot') {
      throw new WorkbenchMcpError(
        'workbench_permission_denied',
        'workbench_propose_stage_action is only available during an active Requirement Bot turn.'
      )
    }
    if (tool === 'workbench_upsert_stage_note' && callerScope === 'bot') {
      throw new WorkbenchMcpError(
        'workbench_permission_denied',
        'Requirement Bot cannot write private local stage notes. Only an active dev session may maintain its own stage note.'
      )
    }
    if (BOT_DISALLOWED_DIRECT_BROADCAST_TOOLS.has(tool) && callerScope === 'bot') {
      throw new WorkbenchMcpError(
        'workbench_permission_denied',
        `Direct workflow broadcast tool "${tool}" cannot be executed directly by Requirement Bot without user confirmation. Call workbench_propose_stage_action instead.`
      )
    }

    switch (tool) {
      case 'workbench_update_projects': {
        const parsed = ProjectChange.safeParse(args)
        if (!parsed.success) throw new WorkbenchMcpError('workbench_invalid_args', parsed.error.message)
        const { requirementId, mount = [], unmount = [] } = parsed.data
        const store = this.target.workflowSuggestions
        const turn = callerScope === 'dev' && devSession && store?.currentTurn(devSession, requirementId)
        if (!turn || !devSession || !store || !this.target.setRequirementProjects ||
            turn.session.personalWorktree || turn.session.peerTask) {
          throw new WorkbenchMcpError('workbench_permission_denied', 'Requires an active development turn in this requirement.')
        }
        const ids = projectMounts(turn.session).map(m => m.projectId)
        if ((!mount.length && !unmount.length) || unmount.some(id => !ids.includes(id) || mount.includes(id))) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Pass disjoint project IDs. Only mounted projects can be unmounted.')
        }
        const projects = await this.target.setRequirementProjects({
          requirementId, requirementCode: turn.session.requirementCode ?? '', stageId: turn.sourceStageId,
          sessionId: turn.session.id, projectIds: [...new Set([...ids.filter(id => !unmount.includes(id)), ...mount])]
        }, () => store.currentTurn(devSession, requirementId) === turn && !this.isReadOnlyFrozen(requirementId))
        return {
          ok: true, projects: describeMounts(projects, await this.target.listLocalProjects()),
          primaryProjectId: projects[0]?.projectId ?? null
        }
      }
      case 'workbench_suggest_workflow': {
        if (callerScope !== 'dev' || !devSession || !this.target.workflowSuggestions) {
          throw new WorkbenchMcpError(
            'workbench_permission_denied',
            'Private suggestions require an active Requirement Dev Session.'
          )
        }
        const input = WorkflowSuggestionInputSchema.safeParse(args)
        if (!input.success) {
          const field = input.error.issues[0]?.path.join('.') || 'suggestion'
          throw new WorkbenchMcpError('workbench_invalid_args', `Invalid workflow suggestion field: ${field}.`)
        }
        return this.target.workflowSuggestions.suggest(devSession, input.data, async (id) =>
          (await this.target.fetchRequirementGroupContext(id, { limit: 1 }))?.requirement
        )
      }
      case 'workbench_get_requirement_overview': {
        const buildOverview = async (requirementId: string) => {
          const store = this.target.workflowSuggestions
          const turn = callerScope === 'dev' && devSession && !this.isReadOnlyFrozen(requirementId)
            ? store?.currentTurn(devSession, requirementId)
            : null
          const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
          if (!ctx) return null
          const prd = ctx.requirement.prdContent || ''
          const prdTruncated = args.includeFullPrd !== true && prd.length > 4000
          const workflowTurn = turn ? await store?.overview(turn, ctx.requirement).catch(() => null) : null
          const stageNotes = callerScope === 'dev' && this.target.getStageNote
            ? await Promise.all(ctx.requirement.stages.map(s =>
                this.target.getStageNote!(requirementId, s.id).catch(() => null)))
            : []
          return {
            ...(workflowTurn ? { workflowTurn } : {}),
            requirement: {
              id: ctx.requirement.id,
              code: ctx.requirement.code,
              title: ctx.requirement.title,
              departmentId: ctx.requirement.departmentId ?? null,
              sprintId: ctx.requirement.sprintId ?? null,
              boardStatus: ctx.requirement.boardStatus,
              priority: ctx.requirement.priority,
              ownerUserId: ctx.requirement.ownerUserId ?? null,
              ownerDisplayName: ctx.requirement.ownerDisplayName ?? null,
              canceledAt: ctx.requirement.canceledAt ?? null,
              canceledReason: ctx.requirement.canceledReason ?? null,
              archivedAt: ctx.requirement.archivedAt ?? null,
              groupSessionId: ctx.groupSession.id,
              latestMessageSeq: ctx.latestMessageSeq,
              prdLinks: ctx.requirement.prdLinks ?? [],
              prdTruncated,
              prdExcerpt: prdTruncated ? prd.slice(0, 4000) : prd
            },
            stages: ctx.requirement.stages.map((s, i) => ({
              ...(stageNotes[i]?.markdown ? { localNote: {
                revision: stageNotes[i].revision, updatedAt: stageNotes[i].updatedAt,
                sections: stageNotes[i].sections.map(section => section.key)
              } } : {}),
              id: s.id,
              name: s.name,
              position: s.position,
              status: s.status,
              blockedReason: s.blockedReason ?? null,
              dependsOnStageIds: s.dependsOnStageIds ?? [],
              assigneeUserId: s.assigneeUserId ?? null,
              assigneeDisplayName: s.assigneeDisplayName ?? null,
              assigneeUserIds: Array.isArray(s.assigneeUserIds) ? s.assigneeUserIds : [],
              assignees: Array.isArray(s.assignees) ? s.assignees : []
            })),
            openRequests: (ctx.requirement.latestHandoffs ?? [])
              .filter((h) => h.dispatchStatus && h.dispatchStatus !== 'resolved' && h.dispatchStatus !== 'ignored')
              .map((h) => ({
                id: h.id,
                handoffKind: h.handoffKind,
                fromStageId: h.fromStageId,
                toStageId: h.toStageId,
                openStageIds: h.openStageIds,
                dispatchStatus: h.dispatchStatus,
                reviewHandoffId: h.reviewHandoffId,
                summary: h.markdownContent.slice(0, 400)
              })),
            activeCards: ctx.activeCards.slice(0, 10).map((c) => ({
              messageId: c.id,
              seq: c.seq ?? null,
              cardKind: c.cardPayload?.cardKind ?? null,
              status: c.cardPayload?.status ?? null,
              fromStageId: c.cardPayload?.fromStageId ?? null,
              fromStageName: c.cardPayload?.fromStageName ?? null,
              toStageId: c.cardPayload?.toStageId ?? null,
              toStageName: c.cardPayload?.toStageName ?? null,
              targetDisplayNames: c.cardPayload?.targetDisplayNames ?? [],
              markdownSummary: (c.cardPayload?.markdownSummary || c.content || '').slice(0, 400)
            }))
          }
        }

        if (Array.isArray(args.requirementIds)) {
          const reqIds: string[] = []
          const seen = new Set<string>()
          for (const raw of args.requirementIds) {
            if (typeof raw !== 'string') continue
            const cleaned = raw.trim()
            if (!cleaned || seen.has(cleaned) || reqIds.length >= 20) continue
            seen.add(cleaned)
            reqIds.push(cleaned)
          }
          if (reqIds.length === 0) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              'Provide requirementId or non-empty requirementIds[] (1-20).'
            )
          }
          const fetched = await Promise.all(
            reqIds.map(async (id) => ({ id, overview: await buildOverview(id) }))
          )
          const items: Array<NonNullable<Awaited<ReturnType<typeof buildOverview>>>> = []
          const notFound: string[] = []
          for (const entry of fetched) {
            if (entry.overview) items.push(entry.overview)
            else notFound.push(entry.id)
          }
          return {
            ok: true,
            count: items.length,
            items,
            ...(notFound.length > 0 ? { notFound } : {})
          }
        }

        const requirementId = requireString(args, 'requirementId')
        const overview = await buildOverview(requirementId)
        if (!overview) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        return { ok: true, ...overview }
      }

      case 'workbench_search_group_chat': {
        const requirementId = requireString(args, 'requirementId')
        const query = optionalString(args, 'query') ?? optionalString(args, 'q')
        const author = optionalString(args, 'author')
        const limitRaw = optionalNumber(args, 'limit')
        const limit = Math.max(1, Math.min(20, Math.floor(limitRaw ?? 8)))
        const kinds = Array.isArray(args.kinds)
          ? args.kinds
              .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
              .map((k) => k.trim())
          : undefined
        const cardKinds = Array.isArray(args.cardKinds)
          ? args.cardKinds
              .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
              .map((k) => k.trim())
          : undefined

        if (!this.target.searchRequirementGroup) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'Requirement group chat search is unavailable.'
          )
        }
        const res = await this.target.searchRequirementGroup(requirementId, {
          q: query,
          kinds: kinds && kinds.length > 0 ? kinds : undefined,
          cardKinds: cardKinds && cardKinds.length > 0 ? cardKinds : undefined,
          author,
          limit
        })
        if (!res) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        return {
          ok: true,
          requirementId: res.requirementId,
          requirementCode: res.requirementCode,
          groupSessionId: res.groupSessionId,
          totalMessages: res.totalMessages,
          latestMessageSeq: res.latestMessageSeq,
          hits: res.hits.map((h) => ({
            seq: h.seq,
            messageId: h.messageId,
            kind: h.messageKind,
            cardKind: h.cardKind ?? null,
            cardStatus: h.cardStatus ?? null,
            author: h.authorDisplayName ?? h.authorType,
            createdAt: h.createdAt,
            snippet: h.snippet.slice(0, 180),
            score: h.score,
            ...(h.matchReasons && h.matchReasons.length > 0 ? { matchReasons: h.matchReasons } : {})
          }))
        }
      }

      case 'workbench_read_group_chat': {
        const requirementId = requireString(args, 'requirementId')
        const aroundSeqRaw = optionalNumber(args, 'aroundSeq')
        const aroundSeq =
          typeof aroundSeqRaw === 'number' && aroundSeqRaw > 0
            ? Math.floor(aroundSeqRaw)
            : undefined
        const windowRaw = optionalNumber(args, 'window')
        const windowSize = Math.max(1, Math.min(20, Math.floor(windowRaw ?? 3)))
        const afterSeqRaw = optionalNumber(args, 'afterSeq')
        const afterSeq =
          typeof afterSeqRaw === 'number' && afterSeqRaw > 0 ? Math.floor(afterSeqRaw) : undefined
        const beforeSeqRaw = optionalNumber(args, 'beforeSeq')
        const beforeSeq =
          typeof beforeSeqRaw === 'number' && beforeSeqRaw > 0
            ? Math.floor(beforeSeqRaw)
            : undefined
        const messageIds = Array.isArray(args.messageIds)
          ? args.messageIds
              .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
              .map((id) => id.trim())
              .slice(0, 20)
          : undefined
        const limit = Math.max(1, Math.min(20, Math.floor(optionalNumber(args, 'limit') ?? 8)))

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, {
          ...(aroundSeq ? { aroundSeq, window: windowSize } : {}),
          ...(afterSeq ? { afterSeq } : {}),
          ...(beforeSeq ? { beforeSeq } : {}),
          ...(messageIds && messageIds.length > 0 ? { messageIds } : {}),
          limit
        })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const isTargetedLookup = Boolean(aroundSeq || beforeSeq || (messageIds && messageIds.length > 0))
        const effectiveMax = aroundSeq ? Math.min(41, windowSize * 2 + 1) : limit
        const formatted = formatRequirementGroupContextDelta(
          ctx.messages as unknown as RequirementGroupMessageLike[],
          {
            afterSeq: isTargetedLookup ? 0 : (afterSeq ?? 0),
            isFirstTurn: isTargetedLookup || !afterSeq,
            requirementCode: ctx.requirement.code,
            maxMessages: effectiveMax,
            maxTotalChars: 8000,
            xmlTag: 'requirement_group_chat'
          }
        )
        const messages = (ctx.messages as unknown as RequirementGroupMessageLike[])
          .slice(0, effectiveMax)
          .map((m) => ({
            messageId: m.id,
            seq: m.seq ?? null,
            kind: m.messageKind || (m.authorType === 'system' ? 'system' : 'chat'),
            authorType: m.authorType,
            author: m.authorDisplayName ?? m.authorType,
            content: (m.cardPayload?.markdownContent || m.content || '').slice(0, 2400),
            ...(m.cardPayload
              ? {
                  cardKind: m.cardPayload.cardKind ?? null,
                  cardStatus: m.cardPayload.status ?? null,
                  fromStageName: m.cardPayload.fromStageName ?? null,
                  toStageName: m.cardPayload.toStageName ?? null
                }
              : {}),
            createdAt: m.createdAt ?? null
          }))
        return {
          ok: true,
          requirementId: ctx.requirement.id,
          requirementCode: ctx.requirement.code,
          groupSessionId: ctx.groupSession.id,
          latestMessageSeq: ctx.latestMessageSeq,
          count: messages.length,
          messages,
          transcript: formatted.block || '(no matching messages)'
        }
      }

      case 'workbench_list_local_projects': {
        const [projects, stageBindings, worktrees] = await Promise.all([
          this.target.listLocalProjects(),
          this.target.getStageBindings().catch(() => ({} as Record<string, StageProjectBinding>)),
          this.target.listWorktrees().catch(() => [] as WorktreeInfo[])
        ])
        const activeProjects = projects.filter((p) => !p.archived)
        const requirementId = optionalString(args, 'requirementId')
        const turn = callerScope === 'dev' && devSession && requirementId
          ? this.target.workflowSuggestions?.currentTurn(devSession, requirementId) : null
        const projectItems = await Promise.all(
          activeProjects.map(async (p) => {
            const profile = scanProjectProfile(p)
            const docSummary = await readProjectDocSummary(p)
            return {
              id: p.id,
              name: p.name,
              folderPath: p.folderPath,
              gitRemote: profile?.gitRemote ?? null,
              docSummary,
              stacks: profile?.stacks ?? [],
              frameworks: (profile?.frameworks ?? []).slice(0, 8),
              defaultAgentType: p.defaultAgentType ?? null,
              defaultModelId: p.defaultModelId ?? null,
              existingWorktrees: worktrees
                .filter((w) => w.projectId === p.id)
                .map((w) => ({
                  requirementId: w.requirementId,
                  requirementCode: w.requirementCode,
                  worktreePath: w.worktreePath,
                  branch: w.branch
                }))
            }
          })
        )
        return {
          ok: true,
          mountedProjects: turn ? describeMounts(projectMounts(turn.session), activeProjects) : undefined,
          projects: projectItems,
          stageBindings: Object.entries(stageBindings).map(([stageId, binding]) => ({
            stageId,
            requirementId: binding.requirementId,
            localProjectId: binding.localProjectId,
            additionalProjectIds: binding.additionalProjectIds ?? [],
            source: binding.source ?? 'manual'
          }))
        }
      }

      case 'workbench_list_requirement_sessions': {
        const requirementId = requireString(args, 'requirementId')
        const sessions = await this.target.listRequirementSessions(requirementId)
        return {
          ok: true,
          requirementId,
          sessions: sessions.map((s) => ({
            id: s.id,
            title: s.title,
            stageId: s.requirementStageId ?? null,
            projectId: s.projectId,
            projects: projectMounts(s),
            workspacePath: s.workspacePath,
            worktreeBranch: s.worktreeBranch ?? null,
            agentType: s.agentType,
            modelId: s.modelId,
            status: s.status,
            messageCount: s.messageCount,
            lastMessagePreview: s.lastMessagePreview.slice(0, 200)
          }))
        }
      }

      case 'workbench_read_session_messages': {
        const requirementId = requireString(args, 'requirementId')
        const sessionId = requireString(args, 'sessionId')
        const limit = Math.max(1, Math.min(20, Math.floor(optionalNumber(args, 'limit') ?? 6)))
        const session = await this.target.getLocalSession(sessionId)
        if (!session || (callerScope === 'sessions' && (session.groupSessionId || session.sessionRole === 'requirement_bot'))) {
          throw new WorkbenchMcpError('workbench_not_found', `Session ${sessionId} not found.`)
        }
        if (session.requirementId !== requirementId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Session ${sessionId} does not belong to requirement ${requirementId}.`
          )
        }
        const recent = session.messages
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .slice(-limit)
          .map((m) => ({
            id: m.id,
            role: m.role,
            createdAt: m.createdAt,
            text: extractCompactMessageText(m).slice(0, 1200)
          }))
        return {
          ok: true,
          sessionId: session.id,
          title: session.title,
          status: session.status,
          messages: recent
        }
      }

      case 'workbench_create_session': {
        const requirementId = requireString(args, 'requirementId')
        const title = optionalString(args, 'title')
        const stageId = optionalString(args, 'stageId') ?? null
        const projectId = optionalString(args, 'projectId') ?? null
        const extras = z.array(z.string().trim().min(1)).optional().safeParse(args.additionalProjectIds)
        if (!extras.success || (!projectId && extras.data?.length)) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Additional projects require a primary projectId and a list of local project IDs.')
        }
        const useWorktree = optionalBoolean(args, 'useWorktree') ?? true
        const rawAgent = optionalString(args, 'agentType')
        const agentType: AgentKind =
          isAgentKind(rawAgent)
            ? rawAgent
            : this.target.getDefaultAgentType()
        const modelId = optionalString(args, 'modelId') ?? undefined
        const rawEffort = optionalString(args, 'reasoningEffort')
        const reasoningEffort: ReasoningEffort | undefined =
          rawEffort === 'low' ||
          rawEffort === 'medium' ||
          rawEffort === 'high' ||
          rawEffort === 'xhigh' ||
          rawEffort === 'max' ||
          rawEffort === 'ultra'
            ? rawEffort
            : undefined
        const initialPrompt = optionalString(args, 'initialPrompt') ?? null
        const focus = optionalBoolean(args, 'focus') ?? true

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 }).catch(() => null)
        const stage = stageId
          ? (ctx?.requirement.stages.find((s) => s.id === stageId) ?? null)
          : null
        if (callerScope === 'sessions' && (!ctx || (stageId && !stage))) {
          throw new WorkbenchMcpError('workbench_not_found', 'Could not verify the target requirement or stage.')
        }

        // Validate projectId if provided
        if (projectId) {
          const projects = await this.target.listLocalProjects()
          const unknown = [projectId, ...extras.data ?? []].find(id => !projects.some(p => p.id === id && !p.archived))
          if (unknown) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              `Unknown or archived local projectId "${unknown}". Call workbench_list_local_projects first.`
            )
          }
        }

        const created = await this.target.createRequirementSession({
          requirementId,
          requirementCode: ctx?.requirement.code ?? null,
          requirementTitle: ctx?.requirement.title ?? null,
          requirementStageId: stage?.id ?? stageId,
          requirementStageName: stage?.name ?? null,
          requirementGroupSessionId: ctx?.groupSession.id ?? null,
          projectId,
          additionalProjectIds: extras.data,
          useWorktree: Boolean(projectId) && useWorktree,
          saveStageBinding: Boolean(projectId && (stage?.id ?? stageId)),
          agentType,
          modelId,
          reasoningEffort,
          title,
          requirementContextEnabled: true,
          initialPrompt
        })

        if (!created.ok || !created.session) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            created.error || 'Failed to create requirement session.'
          )
        }

        const initialPromptSent = Boolean(initialPrompt && created.initialSendResult?.ok)
        const summary = sessionToSummary(created.session)
        this.target.emitBotEffect({
          type: 'session_created',
          requirementId,
          session: summary,
          focus
        })

        const actionId = `act-${randomUUID().slice(0, 8)}`
        this.recordLedgerAction(
          requirementId,
          callerScope,
          {
            id: actionId,
            type: 'create_session',
            status: 'executed',
            initialPromptSent: initialPrompt ? initialPromptSent : undefined,
            summary: created.session.title,
            sessionId: created.session.id,
            sessionTitle: created.session.title,
            stageId: stage?.id ?? stageId,
            stageName: stage?.name ?? null
          },
          summary
        )

        return {
          ok: true,
          actionId,
          sessionId: created.session.id,
          ...(callerScope === 'bot' && (!initialPrompt || initialPromptSent) ? { guidance: BOT_DISPATCH_GUIDANCE } : {}),
          session: {
            id: created.session.id,
            title: created.session.title,
            stageId: created.session.requirementStageId ?? null,
            projectId: created.session.projectId,
            projects: projectMounts(created.session),
            workspacePath: created.session.workspacePath,
            worktreePath: created.session.worktreePath ?? null,
            worktreeBranch: created.session.worktreeBranch ?? null,
            agentType: created.session.agentType,
            modelId: created.session.modelId,
            initialPromptSent
          }
        }
      }

      case 'workbench_migrate_current_session': {
        if (callerScope !== 'sessions' || !callerSession) {
          throw new WorkbenchMcpError(
            'workbench_permission_denied',
            'workbench_migrate_current_session is only available from an ordinary enterprise chat session.'
          )
        }
        if (!this.target.migrateSessionToRequirement) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'Session migration to requirement is unavailable.'
          )
        }

        const requirementId = requireString(args, 'requirementId')
        const requestedStageId = optionalString(args, 'stageId') ?? null
        const requestedProjectId = optionalString(args, 'projectId')
        const extras = z.array(z.string().trim().min(1)).optional().safeParse(args.additionalProjectIds)
        if (!extras.success) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'additionalProjectIds must be an array of non-empty local project IDs.'
          )
        }
        const useWorktree = optionalBoolean(args, 'useWorktree')
        const title = optionalString(args, 'title') ?? null
        const focus = optionalBoolean(args, 'focus') ?? true

        const session = await this.target.getLocalSession(callerSession)
        if (!session) {
          throw new WorkbenchMcpError('workbench_not_found', `Session ${callerSession} not found.`)
        }
        if (session.groupSessionId || session.sessionRole === 'requirement_bot' || session.peerTask) {
          throw new WorkbenchMcpError(
            'workbench_permission_denied',
            'Only ordinary direct or project sessions can be migrated into a requirement.'
          )
        }
        if (session.requirementId && session.requirementId !== requirementId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Current session already belongs to requirement ${session.requirementId}.`
          )
        }

        const ctx = await this.target
          .fetchRequirementGroupContext(requirementId, { limit: 1 })
          .catch(() => null)
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', 'Could not verify the target requirement.')
        }
        if (ctx.requirement.archivedAt || ctx.requirement.canceledAt) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'Cannot migrate a session into an archived or canceled requirement.'
          )
        }

        const resolvedStage = requestedStageId
          ? (ctx.requirement.stages.find((s) => s.id === requestedStageId) ?? null)
          : selectDefaultStageForMigration(ctx.requirement.stages, this.target.getCurrentUserId())
        if (requestedStageId && !resolvedStage) {
          throw new WorkbenchMcpError(
            'workbench_not_found',
            `Stage ${requestedStageId} was not found in requirement ${ctx.requirement.code}.`
          )
        }

        const effectivePrimaryProjectId = requestedProjectId ?? session.projectId ?? null
        if (!effectivePrimaryProjectId && extras.data?.length) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'Additional projects require a primary projectId.'
          )
        }

        const explicitProjectIds = [
          ...(requestedProjectId ? [requestedProjectId] : []),
          ...(extras.data ?? [])
        ]
        if (explicitProjectIds.length > 0) {
          const projects = await this.target.listLocalProjects()
          const unknown = explicitProjectIds.find(
            (id) => !projects.some((p) => p.id === id && !p.archived)
          )
          if (unknown) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              `Unknown or archived local projectId "${unknown}". Call workbench_list_local_projects first.`
            )
          }
        }

        const migrated = await this.target.migrateSessionToRequirement(
          {
            sessionId: callerSession,
            requirementId: ctx.requirement.id,
            requirementCode: ctx.requirement.code,
            requirementTitle: ctx.requirement.title,
            requirementStageId: resolvedStage?.id ?? null,
            requirementStageName: resolvedStage?.name ?? null,
            requirementGroupSessionId: ctx.groupSession.id,
            ...(requestedProjectId !== undefined ? { projectId: requestedProjectId } : {}),
            ...(extras.data !== undefined ? { additionalProjectIds: extras.data } : {}),
            ...(useWorktree !== undefined ? { useWorktree } : {}),
            saveStageBinding: Boolean(effectivePrimaryProjectId && resolvedStage?.id),
            title,
            focus
          },
          { fromAgentTurn: true, requirement: ctx.requirement }
        )

        if (!migrated.ok || !migrated.session) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            migrated.error || 'Failed to migrate current session into the requirement.'
          )
        }

        return {
          ok: true,
          alreadyAttached: Boolean(migrated.alreadyAttached),
          sessionId: migrated.session.id,
          requirementId: ctx.requirement.id,
          requirementCode: ctx.requirement.code,
          requirementTitle: ctx.requirement.title,
          stageId: migrated.session.requirementStageId ?? null,
          stageName: resolvedStage?.name ?? null,
          workspaceChanged: Boolean(migrated.workspaceChanged),
          session: {
            id: migrated.session.id,
            title: migrated.session.title,
            stageId: migrated.session.requirementStageId ?? null,
            projectId: migrated.session.projectId,
            projects: projectMounts(migrated.session),
            workspacePath: migrated.session.workspacePath,
            worktreePath: migrated.session.worktreePath ?? null,
            worktreeBranch: migrated.session.worktreeBranch ?? null
          },
          note: migrated.workspaceChanged && migrated.session.workspacePath
            ? `Session migrated into requirement ${ctx.requirement.code}. New workspace path: ${migrated.session.workspacePath}${migrated.session.worktreeBranch ? ` (branch ${migrated.session.worktreeBranch})` : ''}. Native cwd, sandbox roots, and full requirement workbench tools take effect on the next turn; do not edit files in the old checkout.`
            : `Session migrated into requirement ${ctx.requirement.code}. Full requirement workbench tools take effect on the next turn.`
        }
      }

      case 'workbench_send_to_session': {
        const requirementId = requireString(args, 'requirementId')
        const sessionId = requireString(args, 'sessionId')
        const prompt = requireString(args, 'prompt')
        const focus = optionalBoolean(args, 'focus') ?? true

        const session = await this.target.getLocalSession(sessionId)
        if (!session || (callerScope === 'sessions' && (session.groupSessionId || session.sessionRole === 'requirement_bot'))) {
          throw new WorkbenchMcpError('workbench_not_found', `Session ${sessionId} not found.`)
        }
        if (session.requirementId && this.isReadOnlyFrozen(session.requirementId)) {
          throw new WorkbenchMcpError(
            'FORBIDDEN',
            `Tool "${tool}" is forbidden while requirement ${session.requirementId} is in a read-only freeze.`
          )
        }
        if (session.requirementId !== requirementId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Session ${sessionId} does not belong to requirement ${requirementId}.`
          )
        }

        const sent = await this.target.sendOrQueueToSession(sessionId, prompt)
        if (!sent.ok) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            sent.error || 'Failed to send prompt to session.'
          )
        }

        this.target.emitBotEffect({
          type: 'session_messaged',
          requirementId,
          sessionId,
          queued: Boolean(sent.queued),
          focus
        })

        const actionId = `act-${randomUUID().slice(0, 8)}`
        this.recordLedgerAction(requirementId, callerScope, {
          id: actionId,
          type: 'send_to_session',
          status: sent.queued ? 'queued' : 'executed',
          summary: session.title,
          sessionId: session.id,
          sessionTitle: session.title
        })

        return {
          ok: true,
          actionId,
          sessionId: session.id,
          sessionTitle: session.title,
          ...(callerScope === 'bot' ? { guidance: BOT_DISPATCH_GUIDANCE } : {}),
          queued: Boolean(sent.queued)
        }
      }

      case 'workbench_focus_session': {
        const requirementId = requireString(args, 'requirementId')
        const sessionId = requireString(args, 'sessionId')

        const session = await this.target.getLocalSession(sessionId)
        if (!session) {
          throw new WorkbenchMcpError('workbench_not_found', `Session ${sessionId} not found.`)
        }
        if (session.requirementId && this.isReadOnlyFrozen(session.requirementId)) {
          throw new WorkbenchMcpError(
            'FORBIDDEN',
            `Tool "${tool}" is forbidden while requirement ${session.requirementId} is in a read-only freeze.`
          )
        }
        if (session.requirementId !== requirementId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Session ${sessionId} does not belong to requirement ${requirementId}.`
          )
        }

        this.target.emitBotEffect({
          type: 'session_focused',
          requirementId,
          sessionId
        })

        const actionId = `act-${randomUUID().slice(0, 8)}`
        this.recordLedgerAction(requirementId, callerScope, {
          id: actionId,
          type: 'focus_session',
          status: 'executed',
          summary: session.title,
          sessionId: session.id,
          sessionTitle: session.title
        })

        return { ok: true, actionId, sessionId: session.id, sessionTitle: session.title }
      }

      case 'workbench_start_my_stage': {
        const requirementId = requireString(args, 'requirementId')
        const stageId = requireString(args, 'stageId')
        const currentUserId = this.target.getCurrentUserId()

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const stage = ctx.requirement.stages.find((s) => s.id === stageId)
        if (!stage) {
          throw new WorkbenchMcpError('workbench_not_found', `Stage ${stageId} not found in requirement.`)
        }
        if (!currentUserId || !isStageAssignedToUser(stage, currentUserId)) {
          throw new WorkbenchMcpError(
            'workbench_permission_denied',
            `Stage "${stage.name}" is not assigned to the current user. Call workbench_propose_stage_action instead to request user confirmation.`
          )
        }
        const transition = resolveStageTransition('start', stage.status)
        if (!transition.allowed) {
          throw new WorkbenchMcpError(
            'workbench_invalid_transition',
            `Cannot start stage "${stage.name}" from status "${stage.status}".`
          )
        }

        const res = await this.target.transitionStage(requirementId, stageId, 'start')
        if (!res.ok) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            res.error || 'Failed to start stage.'
          )
        }

        this.target.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId,
          reason: 'bot_mcp_start_stage'
        })

        const actionId = `act-${randomUUID().slice(0, 8)}`
        this.recordLedgerAction(requirementId, callerScope, {
          id: actionId,
          type: 'workflow_stage_action',
          status: 'executed',
          summary: `start · ${stage.name}`,
          stageId: stage.id,
          stageName: stage.name
        })

        return { ok: true, actionId, stageId: stage.id, stageName: stage.name, status: 'active' }
      }

      case 'workbench_propose_stage_action': {
        const requirementId = requireString(args, 'requirementId')
        const stageId = requireString(args, 'stageId')
        const command = requireString(args, 'command')
        const summary = requireString(args, 'summary')
        const targetStageId = optionalString(args, 'targetStageId') ?? null
        const dispatchKindRaw = optionalString(args, 'dispatchKind')
        const dispatchKind =
          dispatchKindRaw === 'task_dispatch' ||
          dispatchKindRaw === 'rework' ||
          dispatchKindRaw === 'contract_change'
            ? dispatchKindRaw
            : undefined
        const markdownContent = optionalString(args, 'markdownContent') ?? null

        if (
          command !== 'start' &&
          command !== 'reopen' &&
          command !== 'skip' &&
          command !== 'restore' &&
          command !== 'dispatch' &&
          command !== 'handoff'
        ) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            `Unsupported workflow command "${command}".`
          )
        }

        if (!this.activeLedgersByReq.has(requirementId)) {
          throw new WorkbenchMcpError(
            'workbench_permission_denied',
            `No active Requirement Bot turn ledger for requirement ${requirementId}.`
          )
        }
        if (command === 'dispatch' && (!targetStageId || !markdownContent)) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'command "dispatch" requires both "targetStageId" and "markdownContent".'
          )
        }
        if (command === 'handoff' && !markdownContent) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'command "handoff" requires non-empty "markdownContent".'
          )
        }

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const stage = ctx.requirement.stages.find((s) => s.id === stageId)
        if (!stage) {
          throw new WorkbenchMcpError('workbench_not_found', `Stage ${stageId} not found in requirement.`)
        }

        const actionId = `act-${randomUUID().slice(0, 8)}`
        const confirmationPayload: Record<string, unknown> = {
          type: 'workflow_stage_action',
          command,
          stageId: stage.id,
          stageName: stage.name,
          summary,
          ...(command === 'handoff' && dispatchKind !== 'contract_change' ? readHandoffRouting(args, !!targetStageId) : {}),
          ...(targetStageId ? { targetStageId } : {}),
          ...(dispatchKind ? { dispatchKind } : {}),
          ...(markdownContent ? { markdownContent } : {})
        }

        this.recordLedgerAction(requirementId, callerScope, {
          id: actionId,
          type: 'workflow_stage_action',
          status: 'needs_confirmation',
          summary,
          stageId: stage.id,
          stageName: stage.name,
          confirmationPayload
        })

        return {
          ok: true,
          actionId,
          status: 'needs_confirmation',
          message:
            'Action queued for explicit user confirmation in the group chat UI. Do not execute it directly.'
        }
      }

      case 'workbench_dispatch_stage_tasks': {
        const requirementId = requireString(args, 'requirementId')
        const stageId = requireString(args, 'stageId')
        const kindRaw = optionalString(args, 'kind') ?? 'task_dispatch'
        if (
          kindRaw !== 'task_dispatch' &&
          kindRaw !== 'rework' &&
          kindRaw !== 'contract_change'
        ) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            `Invalid dispatch kind "${kindRaw}". Expected task_dispatch, rework, or contract_change.`
          )
        }
        const rawItems = args.items
        if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > 30) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            '"items" must be a non-empty array of 1 to 30 { toStageId, markdownContent } entries.'
          )
        }
        const normalizedItems: Array<{ toStageId: string; markdownContent: string }> = []
        for (let i = 0; i < rawItems.length; i += 1) {
          const entry = asRecord(rawItems[i])
          const toStageId =
            typeof entry.toStageId === 'string' && entry.toStageId.trim()
              ? entry.toStageId.trim()
              : ''
          const markdownContent =
            typeof entry.markdownContent === 'string' && entry.markdownContent.trim()
              ? entry.markdownContent.trim()
              : ''
          if (!toStageId || !markdownContent) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              `items[${i}] requires non-empty "toStageId" and "markdownContent".`
            )
          }
          normalizedItems.push({ toStageId, markdownContent })
        }

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const stagesById = new Map(ctx.requirement.stages.map((s) => [s.id, s]))
        const fromStage = stagesById.get(stageId)
        if (!fromStage) {
          throw new WorkbenchMcpError('workbench_not_found', `Stage ${stageId} not found in requirement.`)
        }
        const targetStageNames: string[] = []
        for (const item of normalizedItems) {
          const targetStage = stagesById.get(item.toStageId)
          if (!targetStage) {
            throw new WorkbenchMcpError(
              'workbench_not_found',
              `Target stage ${item.toStageId} not found in requirement.`
            )
          }
          if (!targetStageNames.includes(targetStage.name)) {
            targetStageNames.push(targetStage.name)
          }
        }

        if (!this.target.dispatchStageTasks) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'dispatchStageTasks target is not configured.'
          )
        }
        const gitRefs = await this.resolveAutoGitRefs(args.gitRefs, requirementId, fromStage.id)

        await this.ensureDevWorkflowBroadcastConfirmed({
          callerScope,
          requirementId,
          requirementCode: ctx.requirement.code,
          requirementTitle: ctx.requirement.title,
          stageId: fromStage.id,
          stageName: fromStage.name,
          tool: 'workbench_dispatch_stage_tasks',
          actionKind: kindRaw,
          summary: `${kindRaw} · ${fromStage.name} -> ${targetStageNames.join(', ')}`,
          targetStageNames,
          markdownPreview: normalizedItems.map((it) => it.markdownContent).join('\n\n---\n\n'),
          gitRefsCount: gitRefs.length
        })

        const res = await this.target.dispatchStageTasks(requirementId, fromStage.id, {
          kind: kindRaw,
          items: normalizedItems,
          gitRefs,
          syncToMemory: false
        })
        if (!res.ok) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            res.error || 'Failed to dispatch stage tasks.'
          )
        }

        this.target.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId,
          reason: 'mcp_dispatch_stage_tasks'
        })

        const handoffs = res.data?.handoffs ?? []
        const notifications = res.data?.notifications ?? []
        if (callerScope === 'bot') {
          const actionId = `act-${randomUUID().slice(0, 8)}`
          this.recordLedgerAction(requirementId, callerScope, {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: `${kindRaw} · ${fromStage.name} -> ${targetStageNames.join(', ')}`,
            stageId: fromStage.id,
            stageName: fromStage.name
          })
        }

        return {
          ok: true,
          requirementId,
          fromStageId: fromStage.id,
          fromStageName: fromStage.name,
          kind: kindRaw,
          handoffsCount: handoffs.length,
          handoffIds: handoffs.map((h) => h.id),
          notifiedCount: notifications.length,
          targetStageNames
        }
      }

      case 'workbench_push_contract_change': {
        const requirementId = requireString(args, 'requirementId')
        const stageId = requireString(args, 'stageId')
        const markdownContent = requireString(args, 'markdownContent')

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const stagesById = new Map(ctx.requirement.stages.map((s) => [s.id, s]))
        const fromStage = stagesById.get(stageId)
        if (!fromStage) {
          throw new WorkbenchMcpError('workbench_not_found', `Stage ${stageId} not found in requirement.`)
        }

        let validatedToStageIds: string[] | undefined
        const targetStageNames: string[] = []
        if (args.toStageIds !== undefined) {
          if (!Array.isArray(args.toStageIds) || args.toStageIds.length > 30) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              '"toStageIds" must be an array of at most 30 stage IDs.'
            )
          }
          const deduped: string[] = []
          for (const rawId of args.toStageIds) {
            const tid = typeof rawId === 'string' ? rawId.trim() : ''
            if (!tid) {
              throw new WorkbenchMcpError('workbench_invalid_args', 'Every entry in "toStageIds" must be a non-empty string.')
            }
            const st = stagesById.get(tid)
            if (!st) {
              throw new WorkbenchMcpError('workbench_not_found', `Target stage ${tid} not found in requirement.`)
            }
            if (!deduped.includes(st.id)) {
              deduped.push(st.id)
              targetStageNames.push(st.name)
            }
          }
          if (deduped.length > 0) {
            validatedToStageIds = deduped
          }
        }

        if (!this.target.submitStageHandoff) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'submitStageHandoff target is not configured.'
          )
        }
        const gitRefs = await this.resolveAutoGitRefs(args.gitRefs, requirementId, fromStage.id)

        await this.ensureDevWorkflowBroadcastConfirmed({
          callerScope,
          requirementId,
          requirementCode: ctx.requirement.code,
          requirementTitle: ctx.requirement.title,
          stageId: fromStage.id,
          stageName: fromStage.name,
          tool: 'workbench_push_contract_change',
          actionKind: 'contract_change',
          summary: `contract_change · ${fromStage.name}${targetStageNames.length > 0 ? ` -> ${targetStageNames.join(', ')}` : ''}`,
          targetStageNames,
          markdownPreview: markdownContent,
          gitRefsCount: gitRefs.length
        })

        const res = await this.target.submitStageHandoff(requirementId, fromStage.id, {
          handoffKind: 'contract_change',
          ...(validatedToStageIds ? { toStageIds: validatedToStageIds } : {}),
          markdownContent,
          gitRefs,
          syncToMemory: false
        })
        if (!res.ok) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            res.error || 'Failed to push contract change.'
          )
        }

        this.target.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId,
          reason: 'mcp_push_contract_change'
        })

        const notifications = res.data?.notifications ?? []
        if (targetStageNames.length === 0) {
          for (const n of notifications) {
            const stName = n.stageName || (n.stageId ? stagesById.get(n.stageId)?.name : null)
            if (stName && !targetStageNames.includes(stName)) {
              targetStageNames.push(stName)
            }
          }
        }

        if (callerScope === 'bot') {
          const actionId = `act-${randomUUID().slice(0, 8)}`
          this.recordLedgerAction(requirementId, callerScope, {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: `contract_change · ${fromStage.name}${targetStageNames.length > 0 ? ` -> ${targetStageNames.join(', ')}` : ''}`,
            stageId: fromStage.id,
            stageName: fromStage.name
          })
        }

        return {
          ok: true,
          requirementId,
          fromStageId: fromStage.id,
          fromStageName: fromStage.name,
          handoffId: res.data?.handoff?.id ?? null,
          handoffKind: 'contract_change' as const,
          notifiedCount: notifications.length,
          targetStageNames
        }
      }

      case 'workbench_submit_stage_handoff': {
        const requirementId = requireString(args, 'requirementId')
        const stageId = requireString(args, 'stageId')
        const markdownContent = requireString(args, 'markdownContent')
        const rawToStageId = optionalString(args, 'toStageId')

        const ctx = await this.target.fetchRequirementGroupContext(requirementId, { limit: 1 })
        if (!ctx) {
          throw new WorkbenchMcpError('workbench_not_found', `Requirement ${requirementId} not found.`)
        }
        const stagesById = new Map(ctx.requirement.stages.map((s) => [s.id, s]))
        const fromStage = stagesById.get(stageId)
        if (!fromStage) {
          throw new WorkbenchMcpError('workbench_not_found', `Stage ${stageId} not found in requirement.`)
        }

        const validatedToStageIds: string[] = []
        const targetStageNames: string[] = []
        const addTargetStage = (tid: string): void => {
          const targetStage = stagesById.get(tid)
          if (!targetStage) {
            throw new WorkbenchMcpError(
              'workbench_not_found',
              `Target stage ${tid} not found in requirement.`
            )
          }
          if (!validatedToStageIds.includes(targetStage.id)) {
            validatedToStageIds.push(targetStage.id)
            targetStageNames.push(targetStage.name)
          }
        }

        if (args.toStageIds !== undefined) {
          if (!Array.isArray(args.toStageIds) || args.toStageIds.length > 30) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              '"toStageIds" must be an array of at most 30 stage IDs.'
            )
          }
          for (const rawId of args.toStageIds) {
            const tid = typeof rawId === 'string' ? rawId.trim() : ''
            if (!tid) {
              throw new WorkbenchMcpError(
                'workbench_invalid_args',
                'Every entry in "toStageIds" must be a non-empty string.'
              )
            }
            addTargetStage(tid)
          }
        }
        if (rawToStageId) {
          addTargetStage(rawToStageId)
        }
        const resolvedToStageId = validatedToStageIds[0] ?? null
        const routing = readHandoffRouting(args, Boolean(resolvedToStageId))
        if (routing.targetMode === 'auto') {
          const suggested = findDefaultCompletionTargets(
            ctx.requirement.stages, stageId, ctx.requirement.latestHandoffs, routing.replyToHandoffIds
          )
          targetStageNames.push(...suggested.map((stage) => stage.name))
        }

        if (!this.target.submitStageHandoff) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'submitStageHandoff target is not configured.'
          )
        }
        const gitRefs = await this.resolveAutoGitRefs(args.gitRefs, requirementId, fromStage.id)

        await this.ensureDevWorkflowBroadcastConfirmed({
          callerScope,
          requirementId,
          requirementCode: ctx.requirement.code,
          requirementTitle: ctx.requirement.title,
          stageId: fromStage.id,
          stageName: fromStage.name,
          tool: 'workbench_submit_stage_handoff',
          actionKind: 'handoff',
          summary: `handoff · ${fromStage.name}${targetStageNames.length ? ` → ${targetStageNames.join(', ')}` : ' · no recipients'}${routing.replyToHandoffIds.length ? ` · ${routing.replyToHandoffIds.length} requests` : ''}`,
          targetStageNames,
          markdownPreview: markdownContent,
          gitRefsCount: gitRefs.length
        })

        const res = await this.target.submitStageHandoff(requirementId, fromStage.id, {
          handoffKind: 'stage_complete',
          ...routing,
          ...(resolvedToStageId ? { toStageId: resolvedToStageId } : {}),
          ...(validatedToStageIds.length > 0 ? { toStageIds: validatedToStageIds } : {}),
          markdownContent,
          gitRefs,
          syncToMemory: false
        })
        if (!res.ok) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            res.error || 'Failed to submit stage handoff.'
          )
        }

        this.target.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId,
          reason: 'mcp_submit_stage_handoff'
        })

        const handoffs = res.data?.handoffs ?? (res.data?.handoff ? [res.data.handoff] : [])
        const finalToStageIds = routing.targetMode === 'selected'
          ? validatedToStageIds
          : handoffs.flatMap((h) => h.toStageId ? [h.toStageId] : [])
        const finalToStageId = finalToStageIds[0] ?? null
        const notifications = res.data?.notifications ?? []
        if (callerScope === 'bot') {
          const actionId = `act-${randomUUID().slice(0, 8)}`
          const finalTargetLabel =
            targetStageNames.length > 0
              ? targetStageNames.join(', ')
              : finalToStageId
                ? (stagesById.get(finalToStageId)?.name ?? null)
                : null
          this.recordLedgerAction(requirementId, callerScope, {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: `handoff · ${fromStage.name}${finalTargetLabel ? ` -> ${finalTargetLabel}` : ''}`,
            stageId: fromStage.id,
            stageName: fromStage.name
          })
        }

        return {
          ok: true,
          requirementId,
          fromStageId: fromStage.id,
          fromStageName: fromStage.name,
          ...routing,
          toStageId: finalToStageId,
          toStageIds: finalToStageIds,
          handoffId: res.data?.handoff?.id ?? handoffs[0]?.id ?? null,
          handoffIds: handoffs.map((h) => h.id),
          handoffKind: 'stage_complete' as const,
          notifiedCount: notifications.length
        }
      }

      case 'workbench_read_stage_note': {
        const boundSession =
          callerScope === 'dev' && callerSession && typeof this.target.getLocalSession === 'function'
            ? await this.target.getLocalSession(callerSession).catch(() => null)
            : null
        const requirementId =
          optionalString(args, 'requirementId') ??
          boundSession?.requirementId?.trim() ??
          ''
        const stageId =
          optionalString(args, 'stageId') ??
          boundSession?.requirementStageId?.trim() ??
          ''
        if (!requirementId) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Missing required string argument "requirementId".')
        }
        if (!stageId) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Missing required string argument "stageId".')
        }
        if (!this.target.getStageNote) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'getStageNote target is not configured.'
          )
        }
        const note = await this.target.getStageNote(requirementId, stageId)
        if (!note) {
          return {
            ok: true,
            exists: false,
            requirementId,
            stageId,
            revision: 0,
            updatedAt: null,
            updatedBy: null,
            aiAutoUpdateLocked: false,
            sectionOwners: {},
            sections: [],
            sectionCount: 0,
            markdown: ''
          }
        }
        const sectionOwners = note.sectionOwners ?? {}
        return {
          ok: true,
          exists: Boolean(note.markdown.trim()),
          requirementId: note.requirementId,
          stageId: note.stageId,
          requirementCode: note.requirementCode ?? null,
          stageName: note.stageName ?? null,
          filePath: note.filePath,
          revision: note.revision,
          updatedAt: note.updatedAt,
          updatedBy: note.updatedBy,
          aiAutoUpdateLocked: Boolean(note.aiAutoUpdateLocked),
          sectionOwners,
          sections: note.sections.map((s) => ({
            key: s.key,
            title: s.title,
            owner: sectionOwners[s.key] ?? note.updatedBy
          })),
          sectionCount: note.sections.length,
          markdown: note.markdown
        }
      }

      case 'workbench_upsert_stage_note': {
        if (args.mode === 'append') {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'Append mode is disabled for stage notes. Always rewrite the brief or section(s) in place with current truth (replace-only).'
          )
        }
        if (args.mode !== undefined && args.mode !== 'replace') {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'Argument "mode" is not supported; stage notes are always replace-only.'
          )
        }

        const argReqId = optionalString(args, 'requirementId')
        const argStageId = optionalString(args, 'stageId')

        // Resolve bound calling dev session via callerSession or workflowSuggestions devSession
        let boundSession: LocalSession | null = null
        if (callerScope === 'dev') {
          if (callerSession && typeof this.target.getLocalSession === 'function') {
            boundSession = await this.target.getLocalSession(callerSession).catch(() => null)
          }
          if (!boundSession && devSession && this.target.workflowSuggestions && argReqId) {
            boundSession = this.target.workflowSuggestions.currentTurn(devSession, argReqId)?.session ?? null
          }
        }

        const boundReqId = boundSession?.requirementId?.trim() || null
        const boundStageId = boundSession?.requirementStageId?.trim() || null

        if (boundReqId && argReqId && argReqId !== boundReqId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Dev session is bound to requirement ${boundReqId} and cannot write stage notes for requirement ${argReqId}.`
          )
        }
        if (boundStageId && argStageId && argStageId !== boundStageId) {
          throw new WorkbenchMcpError(
            'workbench_scope_violation',
            `Dev session is bound to stage ${boundStageId} and cannot write stage notes for another stage (${argStageId}).`
          )
        }

        const requirementId = argReqId ?? boundReqId ?? ''
        const stageId = argStageId ?? boundStageId ?? ''
        if (!requirementId) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Missing required string argument "requirementId".')
        }
        if (!stageId) {
          throw new WorkbenchMcpError('workbench_invalid_args', 'Missing required string argument "stageId".')
        }

        const hasMarkdownArg = args.markdown !== undefined
        const hasSectionsArg = args.sections !== undefined
        const hasSingleSectionArg = args.section !== undefined || args.content !== undefined

        if (hasMarkdownArg && (hasSectionsArg || hasSingleSectionArg)) {
          throw new WorkbenchMcpError(
            'workbench_invalid_args',
            'Pass either "markdown" (full brief replace) OR "sections" / "section"+"content", not both in the same call.'
          )
        }

        let wholeBriefMarkdown: string | null = null
        const rawSections: Record<string, string> = {}
        const sectionTitles: Record<string, string> = {}

        if (hasMarkdownArg) {
          if (typeof args.markdown !== 'string') {
            throw new WorkbenchMcpError('workbench_invalid_args', 'Argument "markdown" must be a string.')
          }
          wholeBriefMarkdown = args.markdown.replace(/\r\n/g, '\n').trim()
          if (!wholeBriefMarkdown) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              'Argument "markdown" must be a non-empty stage working memory document.'
            )
          }
        } else {
          if (hasSectionsArg) {
            if (!args.sections || typeof args.sections !== 'object' || Array.isArray(args.sections)) {
              throw new WorkbenchMcpError(
                'workbench_invalid_args',
                'Argument "sections" must be an object mapping section headings/keys to Markdown strings.'
              )
            }
            for (const [k, v] of Object.entries(args.sections as Record<string, unknown>)) {
              if (!k.trim()) {
                throw new WorkbenchMcpError('workbench_invalid_args', 'Section heading/key must be non-empty.')
              }
              if (typeof v !== 'string') {
                throw new WorkbenchMcpError(
                  'workbench_invalid_args',
                  `Section "${k}" value must be a string (pass "" to delete the section).`
                )
              }
              rawSections[k] = v.trim()
            }
          }
          if (hasSingleSectionArg) {
            const singleSection = requireString(args, 'section')
            if (typeof args.content !== 'string') {
              throw new WorkbenchMcpError(
                'workbench_invalid_args',
                'Missing required string argument "content" when "section" is provided.'
              )
            }
            rawSections[singleSection] = args.content.trim()
            const title = optionalString(args, 'sectionTitle')
            if (title) {
              sectionTitles[singleSection] = title
            }
          }

          if (Object.keys(rawSections).length === 0) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              'Provide "sections" (recommended for incremental updates), "markdown" (for initial creation or full reorganization), or "section" + "content".'
            )
          }
        }

        let expectedRevision: number | undefined
        if (args.expectedRevision !== undefined) {
          if (
            typeof args.expectedRevision !== 'number' ||
            !Number.isInteger(args.expectedRevision) ||
            args.expectedRevision < 0
          ) {
            throw new WorkbenchMcpError(
              'workbench_invalid_args',
              'Argument "expectedRevision" must be a non-negative integer.'
            )
          }
          expectedRevision = args.expectedRevision
        }

        const existingNote = this.target.getStageNote
          ? await this.target.getStageNote(requirementId, stageId).catch(() => null)
          : null

        // Auto-resolve requirementCode & stageName from workbench context/session so metadata is never null
        let resolvedReqCode = boundSession?.requirementCode?.trim() || null
        let resolvedStageName: string | null = null
        if ((!resolvedReqCode || !resolvedStageName) && typeof this.target.fetchRequirementGroupContext === 'function') {
          const ctx = await this.target
            .fetchRequirementGroupContext(requirementId, { limit: 1 })
            .catch(() => null)
          if (ctx?.requirement) {
            if (!resolvedReqCode && ctx.requirement.code?.trim()) {
              resolvedReqCode = ctx.requirement.code.trim()
            }
            const matchedStage = ctx.requirement.stages.find((s) => s.id === stageId)
            if (!resolvedStageName && matchedStage?.name?.trim()) {
              resolvedStageName = matchedStage.name.trim()
            }
          }
        }
        const requirementCode = resolvedReqCode ?? optionalString(args, 'requirementCode') ?? null
        const stageName = resolvedStageName ?? optionalString(args, 'stageName') ?? null

        const formatStoreResult = (res: UpsertStageNoteSectionsResult) => {
          if (!res.ok) {
            if (res.blocked === 'locked') {
              return {
                ok: false,
                blocked: 'locked',
                revision: res.note?.revision ?? 0,
                reason: 'Stage note AI auto-update is locked by user. Leave manual note untouched.'
              }
            }
            if (res.blocked === 'revision_conflict') {
              return {
                ok: false,
                blocked: 'revision_conflict',
                expectedRevision,
                currentRevision: res.note?.revision ?? 0,
                reason: 'Stage note changed since last read. Call workbench_read_stage_note before retrying.'
              }
            }
            return {
              ok: false,
              blocked: 'user_edited',
              revision: res.note?.revision ?? 0,
              skippedUserSections: res.skippedUserSections,
              reason:
                'Stage note contains user-edited section(s). Do not clobber manual edits with a full markdown replace; update only non-user sections via `sections` or leave manual content untouched.'
            }
          }
          const snapshot = res.note!
          const maxChars = res.maxChars ?? STAGE_NOTE_AGENT_MAX_TOTAL_CHARS
          const truncated = Boolean(res.truncated)
          const droppedSections = res.droppedSections ?? []
          const warnings: string[] = []
          if (res.skippedUserSections.length > 0) {
            warnings.push('Skipped user-edited section(s); preserved manual content.')
          }
          if (truncated) {
            warnings.push(
              `Stage note exceeded the length limit (max ${STAGE_NOTE_MAX_SECTION_CHARS}/section, ${maxChars} total) and was truncated${
                droppedSections.length > 0 ? ` (dropped sections: ${droppedSections.join(', ')})` : ''
              }. Call workbench_read_stage_note and tighten prose while preserving exact file paths, contracts, and commands.`
            )
          }
          return {
            ok: true,
            requirementId: snapshot.requirementId,
            stageId: snapshot.stageId,
            requirementCode: snapshot.requirementCode ?? null,
            stageName: snapshot.stageName ?? null,
            filePath: snapshot.filePath,
            revision: snapshot.revision,
            updatedAt: snapshot.updatedAt,
            sectionCount: snapshot.sections.length,
            totalChars: snapshot.markdown.length,
            maxChars,
            truncated,
            ...(droppedSections.length > 0 ? { droppedSections } : {}),
            updatedSections: res.updatedSections,
            deletedSections: res.deletedSections,
            ...(res.skippedUserSections.length > 0
              ? { skippedUserSections: res.skippedUserSections }
              : {}),
            ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {})
          }
        }

        if (wholeBriefMarkdown !== null) {
          if (this.target.replaceStageNoteBrief) {
            const res = await this.target.replaceStageNoteBrief({
              requirementId,
              stageId,
              markdown: wholeBriefMarkdown,
              expectedRevision,
              updatedBy: 'agent',
              requirementCode,
              stageName
            })
            return formatStoreResult(res)
          }
          if (!this.target.upsertStageNote) {
            throw new WorkbenchMcpError(
              'workbench_internal_error',
              'replaceStageNoteBrief/upsertStageNote target is not configured.'
            )
          }
          try {
            const snapshot = await this.target.upsertStageNote({
              requirementId,
              stageId,
              section: 'summary',
              mode: 'replace',
              content: wholeBriefMarkdown,
              requirementCode,
              stageName,
              ...({
                markdown: wholeBriefMarkdown,
                expectedRevision,
                updatedBy: 'agent'
              } as Record<string, unknown>)
            })
            const truncated =
              snapshot.markdown.endsWith('\n…') ||
              snapshot.sections.some((s) => s.content.endsWith('\n…'))
            return {
              ok: true,
              requirementId: snapshot.requirementId,
              stageId: snapshot.stageId,
              requirementCode: snapshot.requirementCode ?? null,
              stageName: snapshot.stageName ?? null,
              filePath: snapshot.filePath,
              revision: snapshot.revision,
              updatedAt: snapshot.updatedAt,
              sectionCount: snapshot.sections.length,
              totalChars: snapshot.markdown.length,
              maxChars: STAGE_NOTE_AGENT_MAX_TOTAL_CHARS,
              truncated,
              ...(truncated
                ? {
                    warning: `Stage note exceeded the length limit (max ${STAGE_NOTE_MAX_SECTION_CHARS}/section, ${STAGE_NOTE_AGENT_MAX_TOTAL_CHARS} total) and was truncated. Call workbench_read_stage_note and tighten prose while preserving exact file paths, contracts, and commands.`
                  }
                : {})
            }
          } catch (err) {
            if (err instanceof StageNoteStoreError) {
              return {
                ok: false,
                blocked: err.code,
                revision: existingNote?.revision ?? 0,
                ...(err.code === 'revision_conflict'
                  ? { expectedRevision, currentRevision: existingNote?.revision ?? 0 }
                  : {}),
                reason: err.message
              }
            }
            throw err
          }
        }

        if (this.target.upsertStageNoteSections) {
          const res = await this.target.upsertStageNoteSections({
            requirementId,
            stageId,
            sections: rawSections,
            ...(Object.keys(sectionTitles).length > 0 ? { sectionTitles } : {}),
            expectedRevision,
            updatedBy: 'agent',
            requirementCode,
            stageName
          })
          return formatStoreResult(res)
        }

        if (!this.target.upsertStageNote) {
          throw new WorkbenchMcpError(
            'workbench_internal_error',
            'upsertStageNote target is not configured.'
          )
        }

        if (existingNote?.aiAutoUpdateLocked) {
          return {
            ok: false,
            blocked: 'locked',
            revision: existingNote.revision,
            reason: 'Stage note AI auto-update is locked by user. Leave manual note untouched.'
          }
        }
        if (expectedRevision !== undefined && expectedRevision !== (existingNote?.revision ?? 0)) {
          return {
            ok: false,
            blocked: 'revision_conflict',
            expectedRevision,
            currentRevision: existingNote?.revision ?? 0,
            reason: 'Stage note changed since last read. Call workbench_read_stage_note before retrying.'
          }
        }
        const skippedUserSections = Object.keys(rawSections).filter(
          (k) => existingNote?.sectionOwners?.[k] === 'user'
        )
        const firstEntry = Object.entries(rawSections)[0]!
        try {
          const snapshot = await this.target.upsertStageNote({
            requirementId,
            stageId,
            section: firstEntry[0],
            ...(sectionTitles[firstEntry[0]] ? { sectionTitle: sectionTitles[firstEntry[0]] } : {}),
            mode: 'replace',
            content: firstEntry[1],
            requirementCode,
            stageName,
            ...({
              sections: rawSections,
              expectedRevision,
              updatedBy: 'agent'
            } as Record<string, unknown>)
          })
          const truncated =
            snapshot.markdown.endsWith('\n…') ||
            snapshot.sections.some((s) => s.content.endsWith('\n…'))
          const warnings: string[] = []
          if (skippedUserSections.length > 0) {
            warnings.push('Skipped user-edited section(s); preserved manual content.')
          }
          if (truncated) {
            warnings.push(
              `Stage note exceeded the length limit (max ${STAGE_NOTE_MAX_SECTION_CHARS}/section, ${STAGE_NOTE_AGENT_MAX_TOTAL_CHARS} total) and was truncated. Call workbench_read_stage_note and tighten prose while preserving exact file paths, contracts, and commands.`
            )
          }
          return {
            ok: true,
            requirementId: snapshot.requirementId,
            stageId: snapshot.stageId,
            requirementCode: snapshot.requirementCode ?? null,
            stageName: snapshot.stageName ?? null,
            filePath: snapshot.filePath,
            revision: snapshot.revision,
            updatedAt: snapshot.updatedAt,
            sectionCount: snapshot.sections.length,
            totalChars: snapshot.markdown.length,
            maxChars: STAGE_NOTE_AGENT_MAX_TOTAL_CHARS,
            truncated,
            ...(skippedUserSections.length > 0 ? { skippedUserSections } : {}),
            ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {})
          }
        } catch (err) {
          if (err instanceof StageNoteStoreError) {
            return {
              ok: false,
              blocked: err.code,
              revision: existingNote?.revision ?? 0,
              ...(err.code === 'revision_conflict'
                ? { expectedRevision, currentRevision: existingNote?.revision ?? 0 }
                : {}),
              reason: err.message
            }
          }
          throw err
        }
      }

      default:
        throw new WorkbenchMcpError('workbench_unknown_tool', `Unknown workbench tool "${tool}".`)
    }
  }
}
