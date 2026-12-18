import type { ExtractedKnowledgeItem, PermissionMode } from './types.js'
import {
  COMPUTER_SERVER_RE,
  MUTATING_COMPUTER_TOOLS,
  SAFE_COMPUTER_READ_TOOLS,
  isComputerServerName,
  parsePrefixedComputerMcpTool,
  resolveCanonicalComputerToolName,
  type ComputerToolName
} from './computer-tools.js'

export { SAFE_COMPUTER_READ_TOOLS, MUTATING_COMPUTER_TOOLS } from './computer-tools.js'

export const SAFE_MEMORY_UPDATE_PRE_COMPACT_ACTIONS = new Set<string>([
  'patch',
  'replace',
  'flag_conflict'
])

export const SAFE_MEMORY_UPDATE_NORMAL_ACTIONS = new Set<string>([
  ...SAFE_MEMORY_UPDATE_PRE_COMPACT_ACTIONS,
  'mark_stale'
])

export const SAFE_SKILL_UPDATE_PRE_COMPACT_ACTIONS = new Set<string>([
  'patch',
  'edit'
])

export const SAFE_SKILL_UPDATE_NORMAL_ACTIONS = new Set<string>([
  ...SAFE_SKILL_UPDATE_PRE_COMPACT_ACTIONS,
  'mark_deprecated'
])

export const DESTRUCTIVE_KNOWLEDGE_ACTIONS = new Set<string>(['remove', 'delete'])

export const PRE_COMPACT_BLOCKED_ACTIONS = new Set<string>([
  'remove',
  'delete',
  'mark_stale',
  'mark_deprecated'
])

const RECORDED_WRITE_ACTIONS = new Set<string>([
  'add',
  'patch',
  'replace',
  'update',
  'flag_conflict',
  'mark_stale',
  'create',
  'edit',
  'mark_deprecated'
])

const UPDATE_ROLLBACK_ACTIONS = new Set<string>([
  'patch',
  'replace',
  'update',
  'edit',
  'flag_conflict',
  'mark_stale',
  'mark_deprecated'
])

export const SAFE_WORKBENCH_NORMAL_TOOLS = new Set<string>([
  'workbench_update_projects',
  'workbench_migrate_current_session',
  'workbench_upsert_stage_note',
  'workbench_suggest_workflow',
  'workbench_read_stage_note',
  'workbench_get_requirement_overview',
  'workbench_search_group_chat',
  'workbench_read_group_chat',
  'workbench_list_local_projects',
  'workbench_list_requirement_sessions',
  'workbench_read_session_messages'
])

const WORKBENCH_TOOL_NAME_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:tboat[-_]workbench(?:__|_|:|\/|\.))?(workbench_[a-z0-9_]+)$/i

export const SAFE_BOARD_READ_TOOLS = new Set<string>([
  'list_requirements',
  'list_sprints',
  'list_requirement_templates',
  'list_team_members',
  'get_requirement_context',
  'search_requirement_group'
])

const BOARD_TOOL_NAME_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:(?:tboat[-_]board|tboat)(?:__|_|:|\/|\.))?([a-z0-9_]+)$/i

const DISALLOWED_TOOL_INPUT_KEYS = [
  'CommandLine',
  'command_line',
  'command',
  'cmd',
  'TargetFile',
  'Path',
  'AbsolutePath',
  'file_path'
] as const

type OptionAKnowledgeToolName =
  | 'search_memory'
  | 'list_memory_summaries'
  | 'get_memories'
  | 'save_memory'
  | 'update_memory'
  | 'search_skill'
  | 'read_skill'
  | 'save_skill'
  | 'update_skill'

const MEMORY_SERVER_RE = /^tboat[-_]memory$/i
const SKILL_SERVER_RE = /^tboat[-_]skill$/i
const BOARD_SERVER_RE = /^tboat[-_]board$/i
const LEGACY_TBOAT_SERVER_RE = /^tboat$/i
const WORKBENCH_SERVER_RE = /^tboat[-_]workbench$/i
const BROWSER_SERVER_RE = /^tboat[-_]browser$/i
const SUBAGENT_SERVER_RE = /^tboat[-_]subagent$/i

export const SUBAGENT_MCP_TOOL_NAMES = [
  'subagent_list_engines',
  'subagent_spawn',
  'subagent_list',
  'subagent_status',
  'subagent_wait',
  'subagent_read',
  'subagent_send',
  'subagent_stop',
  'subagent_reply',
  'subagent_ask_parent',
  'subagent_report_done',
  'subagent_deny_approval',
  'subagent_approve_once',
  'subagent_keep_open'
] as const

export type SubagentMcpToolName = (typeof SUBAGENT_MCP_TOOL_NAMES)[number]

const SUBAGENT_MCP_TOOL_NAME_SET = new Set<string>(SUBAGENT_MCP_TOOL_NAMES)

export function isSubagentMcpToolName(name: string): boolean {
  return typeof name === 'string' && SUBAGENT_MCP_TOOL_NAME_SET.has(name.trim().toLowerCase())
}

const DISALLOWED_SUBAGENT_INPUT_KEYS = new Set<string>([
  'commandline',
  'command_line',
  'command',
  'cmd',
  'script',
  'argv',
  'targetfile',
  'target_file',
  'path',
  'absolutepath',
  'absolute_path',
  'file_path',
  'filepath',
  'code_edit',
  'codeedit',
  'diff',
  'patch'
])

const DISALLOWED_SUBAGENT_NON_WRAPPER_KINDS = new Set<string>([
  'edit',
  'delete',
  'move',
  'write',
  'bash',
  'shell'
])

const SUBAGENT_SERVER_KEYS = ['ServerName', 'serverName', 'server', 'mcpServer'] as const

const DIRECT_SUBAGENT_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/))?tboat[-_]subagent(?:__|_|:|\/|\.)([a-z0-9_]+)$/i

// Matches AGY eager top-level (`mcp_tboat-memory_search_memory`), Codex (`mcp__tboat_memory__search_memory`),
// and prefixed variants (`tboat-memory:save_memory`, `tboat_memory/update_memory`, etc.)
const DIRECT_MEMORY_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:tboat[-_]memory|tboat)(?:__|_|:|\/|\.)(search_memory|list_memory_summaries|get_memories|save_memory|update_memory)$/i

const DIRECT_SKILL_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:tboat[-_]skill|tboat)(?:__|_|:|\/|\.)(search_skill|read_skill|save_skill|update_skill)$/i

const BARE_MEMORY_TOOL_RE = /^(search_memory|list_memory_summaries|get_memories|save_memory|update_memory)$/i
const BARE_SKILL_TOOL_RE = /^(search_skill|read_skill|save_skill|update_skill)$/i

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readFirstNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[]
): string | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

function hasDisallowedInputKey(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) return false
  for (const key of DISALLOWED_TOOL_INPUT_KEYS) {
    const val = obj[key]
    if (val !== undefined && val !== null && val !== '') return true
  }
  return false
}

function hasDisallowedSubagentInputKey(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) return false
  for (const [key, val] of Object.entries(obj)) {
    if (!DISALLOWED_SUBAGENT_INPUT_KEYS.has(key.toLowerCase())) continue
    if (val !== undefined && val !== null && val !== '') return true
  }
  return false
}

function hasConflictingSubagentServerField(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) return false
  for (const key of SUBAGENT_SERVER_KEYS) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() && !SUBAGENT_SERVER_RE.test(val.trim())) {
      return true
    }
  }
  return false
}

function matchSubagentToolOnVerifiedServer(candidate: string): SubagentMcpToolName | null {
  const normalized = candidate.replace(/^Run\s+/i, '').trim()
  if (!normalized) return null
  if (isSubagentMcpToolName(normalized)) {
    return normalized.toLowerCase() as SubagentMcpToolName
  }
  const prefixed = DIRECT_SUBAGENT_TOOL_RE.exec(normalized)
  if (prefixed?.[1] && isSubagentMcpToolName(prefixed[1])) {
    return prefixed[1].toLowerCase() as SubagentMcpToolName
  }
  return null
}

function matchPrefixedSubagentTool(candidate: string): SubagentMcpToolName | null {
  const normalized = candidate.replace(/^Run\s+/i, '').trim()
  if (!normalized) return null
  const prefixed = DIRECT_SUBAGENT_TOOL_RE.exec(normalized)
  if (prefixed?.[1] && isSubagentMcpToolName(prefixed[1])) {
    return prefixed[1].toLowerCase() as SubagentMcpToolName
  }
  return null
}

function isSubagentToolBlockedByPermissionMode(
  toolName: SubagentMcpToolName,
  args: Record<string, unknown>,
  permissionMode?: PermissionMode
): boolean {
  if (permissionMode !== 'plan') return false
  if (toolName === 'subagent_approve_once') return true
  if (toolName === 'subagent_spawn') {
    const workspace =
      typeof args.workspace === 'string' ? args.workspace.trim().toLowerCase() : ''
    if (workspace === 'worktree') return true
  }
  return false
}

function parseOptionalArgsObject(
  source: unknown
): { ok: true; args: Record<string, unknown> | undefined } | { ok: false } {
  if (source === undefined || source === null || source === '') {
    return { ok: true, args: undefined }
  }
  const parsed = parseJsonObjectIfString(source)
  if (!parsed) return { ok: false }
  return { ok: true, args: parsed }
}

function extractTboatSubagentCall(
  toolCall: Record<string, unknown>
): { toolName: SubagentMcpToolName; args: Record<string, unknown> } | null {
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId.trim() : ''
  if (toolCallId.startsWith('interaction_')) return null

  const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  if (rawKind && DISALLOWED_SUBAGENT_NON_WRAPPER_KINDS.has(rawKind)) return null

  const rawInputSource =
    toolCall.rawInput !== undefined
      ? toolCall.rawInput
      : toolCall.arguments !== undefined
        ? toolCall.arguments
        : toolCall.args
  const parsedRawInput = parseOptionalArgsObject(rawInputSource)
  if (!parsedRawInput.ok) return null
  const rawInput = parsedRawInput.args

  if (hasDisallowedSubagentInputKey(rawInput)) return null
  if (hasConflictingSubagentServerField(toolCall) || hasConflictingSubagentServerField(rawInput)) {
    return null
  }

  const explicitName = readFirstNonEmptyString(toolCall, ['name', 'toolName', 'tool'])
  const normalizedExplicitName = explicitName ? explicitName.replace(/^Run\s+/i, '').trim() : ''
  const title = readFirstNonEmptyString(toolCall, ['title'])
  const normalizedTitle = title ? title.replace(/^Run\s+/i, '').trim() : ''

  // Shape A: ACP 1.5 `call_mcp_tool` wrapper (handled BEFORE rejecting kind === 'execute')
  const nestedServer = readFirstNonEmptyString(rawInput, SUBAGENT_SERVER_KEYS)
  const nestedTool = readFirstNonEmptyString(rawInput, ['ToolName', 'toolName', 'tool'])
  const hasExplicitNestedArgsKey = Boolean(
    rawInput && ('Arguments' in rawInput || 'arguments' in rawInput || 'args' in rawInput)
  )
  const isWrapperCall =
    normalizedExplicitName.toLowerCase() === 'call_mcp_tool' ||
    (!normalizedExplicitName &&
      (normalizedTitle.toLowerCase() === 'call_mcp_tool' ||
        (Boolean(nestedServer && nestedTool) &&
          (rawKind === 'execute' || hasExplicitNestedArgsKey || !normalizedTitle))))

  if (isWrapperCall) {
    if (!nestedServer || !SUBAGENT_SERVER_RE.test(nestedServer) || !nestedTool) return null
    const nestedArgs = parseJsonObjectIfString(
      rawInput?.Arguments ?? rawInput?.arguments ?? rawInput?.args
    )
    if (!nestedArgs || hasDisallowedSubagentInputKey(nestedArgs)) return null
    const matched = matchSubagentToolOnVerifiedServer(nestedTool)
    if (!matched) return null
    return { toolName: matched, args: nestedArgs }
  }

  // Shape B: Direct / prefixed `tboat-subagent` tool call
  // NEVER accept kind === 'execute' here (shell commands).
  if (rawKind === 'execute') return null

  // If `name` (or `toolName`/`tool`) is present, NEVER fall back to approving via `title`.
  const callName = normalizedExplicitName || normalizedTitle
  if (!callName) return null

  const explicitServer =
    readFirstNonEmptyString(toolCall, SUBAGENT_SERVER_KEYS) ??
    readFirstNonEmptyString(rawInput, SUBAGENT_SERVER_KEYS)

  const matched = explicitServer
    ? SUBAGENT_SERVER_RE.test(explicitServer)
      ? matchSubagentToolOnVerifiedServer(callName)
      : null
    : matchPrefixedSubagentTool(callName)
  if (!matched) return null

  const args = rawInput ?? {}
  if (hasDisallowedSubagentInputKey(args)) return null
  return { toolName: matched, args }
}

/**
 * Strict auto-approval guard for built-in `tboat-subagent` MCP orchestration tool calls.
 *
 * - Requires `hasSubagentMcp !== false`.
 * - Rejects `interaction_*`, destructive kinds, shell/file input keys (while permitting `workspace_path`),
 *   unverified bare `subagent_*` names, and `title` fallback when `name` is present.
 * - Handles ACP 1.5 `call_mcp_tool` wrappers (including `kind: 'execute'`) with mandatory valid `Arguments`.
 * - In `plan` mode, blocks `subagent_spawn({ workspace: 'worktree' })` and `subagent_approve_once`.
 */
export function isSafeAutoApproveSubagentMcpToolCall(
  toolCall: Record<string, unknown>,
  options?: { permissionMode?: PermissionMode; hasSubagentMcp?: boolean }
): boolean {
  if (options?.hasSubagentMcp === false) return false
  const extracted = extractTboatSubagentCall(toolCall)
  if (!extracted) return false
  if (
    isSubagentToolBlockedByPermissionMode(
      extracted.toolName,
      extracted.args,
      options?.permissionMode
    )
  ) {
    return false
  }
  return true
}

function hasConflictingComputerServerField(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) return false
  for (const key of SUBAGENT_SERVER_KEYS) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() && !COMPUTER_SERVER_RE.test(val.trim())) {
      return true
    }
  }
  return false
}

function stripRunPrefix(candidate: string | null): string {
  return candidate ? candidate.replace(/^Run\s+/i, '').trim() : ''
}

interface InspectedTboatComputerCall {
  isComputerServerCall: boolean
  verified: { toolName: ComputerToolName; args: Record<string, unknown> } | null
}

/**
 * Single unified parser for `tboat_computer` / `tboat-computer` MCP tool calls across
 * Codex (`item/mcpToolCall/requestApproval`, `mcpServer/elicitation/request`) and ACP
 * (`call_mcp_tool` wrappers and direct `mcp_tboat-computer_computer_*` calls, including
 * when ACP emits `kind: 'execute'`).
 *
 * Security invariants:
 * - Never matches bare unverified `computer_*` names without a verified `tboat[-_]computer` server.
 * - Rejects any shell/file input keys (`CommandLine`, `command`, `cmd`, `script`, `path`, `file_path`,
 *   `target_file`, etc.) case-insensitively on both outer `rawInput` and nested wrapper `Arguments`.
 * - Any recognized `tboat[-_]computer` call that fails structural verification or uses an unlisted
 *   tool name returns `{ isComputerServerCall: true, verified: null }` so callers fail closed.
 */
function inspectTboatComputerCall(toolCall: Record<string, unknown>): InspectedTboatComputerCall {
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId.trim() : ''
  if (toolCallId.startsWith('interaction_')) {
    return { isComputerServerCall: false, verified: null }
  }

  const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''

  const rawInputSource =
    toolCall.rawInput !== undefined
      ? toolCall.rawInput
      : toolCall.arguments !== undefined
        ? toolCall.arguments
        : toolCall.args
  const parsedRawInput = parseOptionalArgsObject(rawInputSource)
  const rawInput = parsedRawInput.ok ? parsedRawInput.args : undefined

  const explicitName = readFirstNonEmptyString(toolCall, ['name', 'ToolName', 'toolName', 'tool'])
  const normalizedExplicitName = stripRunPrefix(explicitName)
  const title = readFirstNonEmptyString(toolCall, ['title'])
  const normalizedTitle = stripRunPrefix(title)

  const topLevelServer = readFirstNonEmptyString(toolCall, SUBAGENT_SERVER_KEYS)
  const nestedServer = readFirstNonEmptyString(rawInput, SUBAGENT_SERVER_KEYS)
  const nestedTool = readFirstNonEmptyString(rawInput, ['ToolName', 'toolName', 'tool'])

  const explicitPrefixed = parsePrefixedComputerMcpTool(normalizedExplicitName)
  const titlePrefixed = !normalizedExplicitName ? parsePrefixedComputerMcpTool(normalizedTitle) : null

  const isComputerServerCall =
    isComputerServerName(topLevelServer) ||
    isComputerServerName(nestedServer) ||
    explicitPrefixed !== null ||
    titlePrefixed !== null

  if (!isComputerServerCall) {
    return { isComputerServerCall: false, verified: null }
  }

  // From this point on, the call targets `tboat[-_]computer`. Any structural integrity failure
  // returns `{ isComputerServerCall: true, verified: null }` so security gates fail closed.
  if (!parsedRawInput.ok) {
    return { isComputerServerCall: true, verified: null }
  }
  if (rawKind && DISALLOWED_SUBAGENT_NON_WRAPPER_KINDS.has(rawKind)) {
    return { isComputerServerCall: true, verified: null }
  }
  if (hasDisallowedSubagentInputKey(rawInput)) {
    return { isComputerServerCall: true, verified: null }
  }
  if (hasConflictingComputerServerField(toolCall) || hasConflictingComputerServerField(rawInput)) {
    return { isComputerServerCall: true, verified: null }
  }

  // Shape A: ACP `call_mcp_tool` wrapper (including `kind === 'execute'`)
  const hasExplicitNestedArgsKey = Boolean(
    rawInput && ('Arguments' in rawInput || 'arguments' in rawInput || 'args' in rawInput)
  )
  const isWrapperCall =
    normalizedExplicitName.toLowerCase() === 'call_mcp_tool' ||
    (!normalizedExplicitName &&
      (normalizedTitle.toLowerCase() === 'call_mcp_tool' ||
        (Boolean(nestedServer && nestedTool) &&
          (rawKind === 'execute' || hasExplicitNestedArgsKey || !normalizedTitle))))

  if (isWrapperCall) {
    if (!nestedServer || !isComputerServerName(nestedServer) || !nestedTool) {
      return { isComputerServerCall: true, verified: null }
    }
    const parsedNestedArgs = parseOptionalArgsObject(
      rawInput?.Arguments ?? rawInput?.arguments ?? rawInput?.args
    )
    if (!parsedNestedArgs.ok || hasDisallowedSubagentInputKey(parsedNestedArgs.args)) {
      return { isComputerServerCall: true, verified: null }
    }
    const canonical = resolveCanonicalComputerToolName(stripRunPrefix(nestedTool))
    if (!canonical) {
      return { isComputerServerCall: true, verified: null }
    }
    return {
      isComputerServerCall: true,
      verified: { toolName: canonical, args: parsedNestedArgs.args ?? {} }
    }
  }

  // Shape B: Direct or server-explicit `tboat-computer` / `tboat_computer` tool call.
  // ACP often tags direct prefixed MCP calls (e.g. `mcp_tboat-computer_computer_click`) as
  // `kind: 'execute'`; we allow this ONLY when the name is a strictly anchored canonical tool
  // on the verified `tboat[-_]computer` server and args contain zero shell/file keys (checked above).
  const callName = normalizedExplicitName || normalizedTitle
  if (!callName) {
    return { isComputerServerCall: true, verified: null }
  }

  const explicitServer = topLevelServer ?? nestedServer
  let canonical: ComputerToolName | null = null
  if (explicitServer) {
    if (isComputerServerName(explicitServer)) {
      canonical = resolveCanonicalComputerToolName(callName)
    }
  } else {
    canonical = (explicitPrefixed ?? titlePrefixed)?.canonicalName ?? null
  }

  if (!canonical) {
    return { isComputerServerCall: true, verified: null }
  }

  return {
    isComputerServerCall: true,
    verified: { toolName: canonical, args: rawInput ?? {} }
  }
}

export function isComputerMcpToolCall(toolCall: Record<string, unknown>): boolean {
  return inspectTboatComputerCall(toolCall).isComputerServerCall
}

/**
 * Returns true if the tool call targets `tboat_computer` / `tboat-computer` with a mutating,
 * unknown, or unverified computer tool. Fails closed (`true`) whenever `isComputerMcpToolCall`
 * is true and the call is NOT proven to be a verified `SAFE_COMPUTER_READ_TOOLS` tool.
 */
export function isMutatingComputerMcpToolCall(toolCall: Record<string, unknown>): boolean {
  const inspected = inspectTboatComputerCall(toolCall)
  if (!inspected.isComputerServerCall) return false
  if (!inspected.verified) return true
  return !SAFE_COMPUTER_READ_TOOLS.has(inspected.verified.toolName)
}

/**
 * Returns true ONLY for safe normal-turn auto-approval of `tboat_computer` / `tboat-computer` calls:
 * - Requires `options?.hasComputerMcp === true`.
 * - Read-only tools (`SAFE_COMPUTER_READ_TOOLS`) auto-approve across all 4 permission modes.
 * - Mutating tools (`MUTATING_COMPUTER_TOOLS`) auto-approve ONLY in `full_auto` mode
 *   (declined in `plan`, prompted via ApprovalCard in `ask` / `accept_edits`).
 * - Never auto-approves unknown/unlisted tools or spoofed shell/file inputs.
 */
export function isSafeAutoApproveComputerMcpToolCall(
  toolCall: Record<string, unknown>,
  options?: { hasComputerMcp?: boolean; permissionMode?: PermissionMode }
): boolean {
  if (options?.hasComputerMcp !== true) return false
  const inspected = inspectTboatComputerCall(toolCall)
  if (!inspected.isComputerServerCall || !inspected.verified) return false
  if (SAFE_COMPUTER_READ_TOOLS.has(inspected.verified.toolName)) {
    return true
  }
  if (MUTATING_COMPUTER_TOOLS.has(inspected.verified.toolName)) {
    return options.permissionMode === 'full_auto'
  }
  return false
}

function parseJsonObjectIfString(value: unknown): Record<string, unknown> | null {
  if (isPlainObject(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      const parsed = JSON.parse(trimmed)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

function matchKnowledgeToolOnServer(
  serverName: string,
  toolName: string
): OptionAKnowledgeToolName | null {
  if (MEMORY_SERVER_RE.test(serverName) || LEGACY_TBOAT_SERVER_RE.test(serverName)) {
    const m = DIRECT_MEMORY_TOOL_RE.exec(toolName) ?? BARE_MEMORY_TOOL_RE.exec(toolName)
    if (m?.[1]) return m[1].toLowerCase() as OptionAKnowledgeToolName
  }
  if (SKILL_SERVER_RE.test(serverName) || LEGACY_TBOAT_SERVER_RE.test(serverName)) {
    const s = DIRECT_SKILL_TOOL_RE.exec(toolName) ?? BARE_SKILL_TOOL_RE.exec(toolName)
    if (s?.[1]) return s[1].toLowerCase() as OptionAKnowledgeToolName
  }
  return null
}

function extractTboatKnowledgeCall(
  toolCall: Record<string, unknown>
): { toolName: OptionAKnowledgeToolName; args: Record<string, unknown> } | null {
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId.trim() : ''
  if (toolCallId.startsWith('interaction_')) return null

  const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  if (rawKind === 'edit' || rawKind === 'delete' || rawKind === 'move') return null

  const rawInput =
    parseJsonObjectIfString(toolCall.rawInput) ??
    parseJsonObjectIfString(toolCall.arguments) ??
    undefined
  if (hasDisallowedInputKey(rawInput)) return null

  const callName = readFirstNonEmptyString(toolCall, ['name', 'toolName', 'tool', 'title']) ?? ''
  const normalizedCallName = callName.replace(/^Run\s+/i, '').trim()

  // Shape A: ACP 1.5 `call_mcp_tool` wrapper (often tagged kind="execute")
  const nestedServer = readFirstNonEmptyString(rawInput, [
    'ServerName',
    'serverName',
    'server',
    'mcpServer'
  ])
  const nestedTool = readFirstNonEmptyString(rawInput, ['ToolName', 'toolName', 'tool'])
  if (normalizedCallName === 'call_mcp_tool' || (nestedServer && nestedTool)) {
    if (!nestedServer || !nestedTool) return null
    const nestedArgs = parseJsonObjectIfString(
      rawInput?.Arguments ?? rawInput?.arguments ?? rawInput?.args
    )
    if (!nestedArgs || hasDisallowedInputKey(nestedArgs)) return null
    const matched = matchKnowledgeToolOnServer(nestedServer, nestedTool)
    if (!matched) return null
    return { toolName: matched, args: nestedArgs }
  }

  // Shape B: Direct MCP tool call (including AGY eager `mcp_tboat-memory_search_memory` with kind="other")
  // NEVER accept rawKind === 'execute' here (shell commands).
  if (rawKind === 'execute') return null

  const explicitServer =
    readFirstNonEmptyString(toolCall, ['serverName', 'server', 'mcpServer']) ??
    readFirstNonEmptyString(rawInput, ['serverName', 'server', 'mcpServer'])

  let matched: OptionAKnowledgeToolName | null = null
  if (explicitServer) {
    matched = matchKnowledgeToolOnServer(explicitServer, normalizedCallName)
  } else {
    const directMem = DIRECT_MEMORY_TOOL_RE.exec(normalizedCallName)
    const directSkill = DIRECT_SKILL_TOOL_RE.exec(normalizedCallName)
    if (directMem?.[1]) matched = directMem[1].toLowerCase() as OptionAKnowledgeToolName
    else if (directSkill?.[1]) matched = directSkill[1].toLowerCase() as OptionAKnowledgeToolName
  }
  if (!matched) return null

  const args = rawInput ?? parseJsonObjectIfString(toolCall.args) ?? {}
  if (hasDisallowedInputKey(args)) return null
  return { toolName: matched, args }
}

/**
 * Returns true ONLY for safe Option A knowledge MCP calls on `tboat-memory` / `tboat-skill`
 * (`search_memory`, `save_memory`, `update_memory`, `search_skill`, `read_skill`, `save_skill`, `update_skill`).
 *
 * Hard-blocks `tboat-board`, `tboat-workbench`, `tboat-browser`, destructive `remove`/`delete`,
 * non-tboat servers, shell/file inputs, and during `preCompactOnly` (default `true`) also blocks
 * `mark_stale` and `mark_deprecated`.
 */
export function isSafeAutoApproveTboatKnowledgeToolCall(
  toolCall: Record<string, unknown>,
  options?: { preCompactOnly?: boolean }
): boolean {
  const preCompactOnly = options?.preCompactOnly !== false
  const extracted = extractTboatKnowledgeCall(toolCall)
  if (!extracted) return false

  const { toolName, args } = extracted
  if (
    toolName === 'search_memory' ||
    toolName === 'list_memory_summaries' ||
    toolName === 'get_memories' ||
    toolName === 'save_memory' ||
    toolName === 'search_skill' ||
    toolName === 'read_skill' ||
    toolName === 'save_skill'
  ) {
    return true
  }

  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (!action || DESTRUCTIVE_KNOWLEDGE_ACTIONS.has(action)) return false
  if (toolName === 'update_memory') {
    return preCompactOnly
      ? SAFE_MEMORY_UPDATE_PRE_COMPACT_ACTIONS.has(action)
      : SAFE_MEMORY_UPDATE_NORMAL_ACTIONS.has(action)
  }
  if (toolName === 'update_skill') {
    return preCompactOnly
      ? SAFE_SKILL_UPDATE_PRE_COMPACT_ACTIONS.has(action)
      : SAFE_SKILL_UPDATE_NORMAL_ACTIONS.has(action)
  }
  return false
}

export function isDestructiveTboatKnowledgeToolCall(
  toolCall: Record<string, unknown>
): boolean {
  const extracted = extractTboatKnowledgeCall(toolCall)
  if (!extracted) return false
  const action =
    typeof extracted.args.action === 'string' ? extracted.args.action.trim().toLowerCase() : ''
  return DESTRUCTIVE_KNOWLEDGE_ACTIONS.has(action)
}

/**
 * Classifies a Codex `mcpServer/elicitation/request` or `item/mcpToolCall/requestApproval` payload.
 * Recognizes ONLY `tboat-memory`/`tboat_memory` and `tboat-skill`/`tboat_skill` (plus legacy `tboat`
 * knowledge verb tools); `tboat-board`/`tboat_board`, `tboat_workbench`, `tboat_browser` return `'other'`.
 */
export function classifyCodexTboatElicitation(
  params: Record<string, unknown>,
  options?: { preCompactOnly?: boolean }
): 'safe_knowledge' | 'destructive_knowledge' | 'other' {
  const preCompactOnly = options?.preCompactOnly !== false
  const toolName = readFirstNonEmptyString(params, ['toolName', 'tool', 'name'])
  let serverName = readFirstNonEmptyString(params, ['serverName', 'server', 'mcpServer']) ?? ''

  // Infer Option A knowledge server from prefixed tool names like `mcp__tboat_memory__save_memory`
  // or `mcp_tboat-skill_save_skill` when the caller omits serverName/mcpServer.
  if (!serverName && toolName) {
    if (DIRECT_MEMORY_TOOL_RE.test(toolName)) {
      serverName = 'tboat-memory'
    } else if (DIRECT_SKILL_TOOL_RE.test(toolName)) {
      serverName = 'tboat-skill'
    }
  }

  const isMemoryServer = MEMORY_SERVER_RE.test(serverName)
  const isSkillServer = SKILL_SERVER_RE.test(serverName)
  const isLegacyTboat = LEGACY_TBOAT_SERVER_RE.test(serverName)
  if (!isMemoryServer && !isSkillServer && !isLegacyTboat) return 'other'

  const args = parseJsonObjectIfString(params.arguments ?? params.args ?? params.rawInput)
  if (toolName) {
    const synthetic: Record<string, unknown> = {
      serverName,
      name: toolName,
      rawInput: args ?? {}
    }
    if (isDestructiveTboatKnowledgeToolCall(synthetic)) return 'destructive_knowledge'
    if (isSafeAutoApproveTboatKnowledgeToolCall(synthetic, { preCompactOnly })) {
      return 'safe_knowledge'
    }
    return 'other'
  }

  const message = typeof params.message === 'string' ? params.message : ''
  // Tighten destructive fallback detection so benign save_memory messages mentioning
  // "remove"/"delete"/"删除" inside user content are not false-denied.
  const isExplicitDestructiveMessage =
    /\baction\b[^a-z0-9_]{0,6}["']?(?:remove|delete)\b/i.test(message) ||
    /\b(?:remove|delete)[-_ ]?(?:memory|skill)\b/i.test(message) ||
    /(?:^|[\s:：(\[])(?:删除|移除)(?:记忆|技能|知识)/.test(message)
  if (isExplicitDestructiveMessage) {
    return 'destructive_knowledge'
  }
  if (
    preCompactOnly &&
    /\b(?:mark_stale|mark_deprecated|post_requirement_note)\b/i.test(message)
  ) {
    return 'other'
  }
  const requestedSchema = isPlainObject(params.requestedSchema) ? params.requestedSchema : null
  const requiredFields = Array.isArray(requestedSchema?.required) ? requestedSchema.required : []
  if (requiredFields.length === 0) {
    // During pre-compact, NEVER blind-approve update_memory / update_skill without structured args.action
    // (otherwise an unprinted action='mark_stale'|'mark_deprecated'|'remove' could slip past).
    const allowedMemoryRe = preCompactOnly
      ? /\b(?:search_memory|list_memory_summaries|get_memories|save_memory)\b/i
      : /\b(?:search_memory|list_memory_summaries|get_memories|save_memory|update_memory)\b/i
    const allowedSkillRe = preCompactOnly
      ? /\b(?:search_skill|read_skill|save_skill)\b/i
      : /\b(?:search_skill|read_skill|save_skill|update_skill)\b/i
    if ((isMemoryServer || isLegacyTboat) && allowedMemoryRe.test(message)) {
      return 'safe_knowledge'
    }
    if ((isSkillServer || isLegacyTboat) && allowedSkillRe.test(message)) {
      return 'safe_knowledge'
    }
  }
  return 'other'
}

export interface SafeCodexMcpToolCallOptions {
  hasSubagentMcp?: boolean
  hasKnowledgeMcp?: boolean
  hasBrowserMcp?: boolean
  hasComputerMcp?: boolean
  hasWorkbenchMcp?: boolean
  permissionMode?: PermissionMode
}

/**
 * Selective normal-turn auto-approval for Codex internal MCP tools (replaces blanket
 * `default_tools_approval_mode="approve"` so pre-compact and destructive checks are NEVER bypassed!).
 */
export function isSafeNormalTurnCodexMcpToolCall(
  params: Record<string, unknown>,
  options?: SafeCodexMcpToolCallOptions
): boolean {
  const hasAnyServerGate =
    options !== undefined &&
    (options.hasKnowledgeMcp !== undefined ||
      options.hasBrowserMcp !== undefined ||
      options.hasComputerMcp !== undefined ||
      options.hasWorkbenchMcp !== undefined ||
      options.hasSubagentMcp !== undefined)
  const allowKnowledge = hasAnyServerGate ? options!.hasKnowledgeMcp === true : true
  const allowBrowser = hasAnyServerGate ? options!.hasBrowserMcp === true : true
  const allowComputer = options?.hasComputerMcp === true
  const allowWorkbench = hasAnyServerGate ? options!.hasWorkbenchMcp === true : true
  const allowSubagent = hasAnyServerGate ? options!.hasSubagentMcp === true : true

  const serverName = readFirstNonEmptyString(params, SUBAGENT_SERVER_KEYS) ?? ''
  const toolName = readFirstNonEmptyString(params, ['ToolName', 'toolName', 'tool', 'name']) ?? ''
  if (
    isDestructiveTboatKnowledgeToolCall({
      serverName,
      name: toolName,
      rawInput: params.arguments ?? params.args ?? params.rawInput
    })
  ) {
    return false
  }
  const classification = classifyCodexTboatElicitation(params, { preCompactOnly: false })
  if (classification === 'destructive_knowledge') {
    return false
  }
  if (classification === 'safe_knowledge') {
    return allowKnowledge
  }
  if (MEMORY_SERVER_RE.test(serverName) || SKILL_SERVER_RE.test(serverName)) {
    return false
  }
  if (BROWSER_SERVER_RE.test(serverName)) {
    return allowBrowser
  }
  const normalizedToolName = toolName.replace(/^Run\s+/i, '').trim()
  if (
    isComputerServerName(serverName) ||
    (!serverName && parsePrefixedComputerMcpTool(normalizedToolName) !== null)
  ) {
    return isSafeAutoApproveComputerMcpToolCall(params, {
      hasComputerMcp: allowComputer,
      permissionMode: options?.permissionMode
    })
  }
  if (
    SUBAGENT_SERVER_RE.test(serverName) ||
    (!serverName && DIRECT_SUBAGENT_TOOL_RE.test(normalizedToolName))
  ) {
    if (!allowSubagent) return false
    if (hasConflictingSubagentServerField(params)) return false
    if (hasDisallowedSubagentInputKey(params)) return false
    const matchedTool = SUBAGENT_SERVER_RE.test(serverName)
      ? matchSubagentToolOnVerifiedServer(normalizedToolName)
      : matchPrefixedSubagentTool(normalizedToolName)
    if (!matchedTool) return false
    const rawArgsSource =
      params.arguments !== undefined
        ? params.arguments
        : params.args !== undefined
          ? params.args
          : params.rawInput
    const parsedArgs = parseOptionalArgsObject(rawArgsSource)
    if (!parsedArgs.ok) return false
    const args = parsedArgs.args ?? {}
    if (hasDisallowedSubagentInputKey(args)) return false
    if (isSubagentToolBlockedByPermissionMode(matchedTool, args, options?.permissionMode)) {
      return false
    }
    return true
  }
  if (WORKBENCH_SERVER_RE.test(serverName)) {
    if (!allowWorkbench) return false
    const match = WORKBENCH_TOOL_NAME_RE.exec(normalizedToolName)
    if (match?.[1]) {
      return SAFE_WORKBENCH_NORMAL_TOOLS.has(match[1].toLowerCase())
    }
    return false
  }
  if (BOARD_SERVER_RE.test(serverName) || LEGACY_TBOAT_SERVER_RE.test(serverName)) {
    const match = BOARD_TOOL_NAME_RE.exec(normalizedToolName)
    if (!match?.[1]) return false
    return SAFE_BOARD_READ_TOOLS.has(match[1].toLowerCase())
  }
  return false
}

function tryParseJsonCandidate(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Try markdown JSON fence or outermost JSON object
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim())
    } catch {
      // fall through
    }
  }
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
    } catch {
      return null
    }
  }
  return null
}

function isKnowledgeKind(val: unknown): val is 'memory' | 'skill' {
  return val === 'memory' || val === 'skill'
}

function unwrapMcpPayload(parsed: unknown): Record<string, unknown> | null {
  if (!isPlainObject(parsed)) return null
  if (parsed.ok === true && isKnowledgeKind(parsed.kind)) {
    return parsed
  }
  if (Array.isArray(parsed.content)) {
    for (const part of parsed.content) {
      if (isPlainObject(part) && typeof part.text === 'string') {
        const inner = tryParseJsonCandidate(part.text)
        if (isPlainObject(inner) && inner.ok === true && isKnowledgeKind(inner.kind)) {
          return inner
        }
      }
    }
  }
  return null
}

/**
 * Parses a structured write result from `save_memory` / `update_memory` / `save_skill` / `update_skill`
 * for compact summary cards and inline `[撤销]` buttons (real undo for BOTH personal & shared creates/updates!).
 */
export function parseExtractedKnowledgeFromToolOutput(
  output: string | undefined
): ExtractedKnowledgeItem | null {
  if (!output || !output.trim()) return null
  const parsed = tryParseJsonCandidate(output)
  const payload = unwrapMcpPayload(parsed)
  if (!payload) return null

  const kind = isKnowledgeKind(payload.kind) ? payload.kind : null
  const id = typeof payload.id === 'string' ? payload.id.trim() : ''
  const action = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : ''
  if (!kind || !id || !RECORDED_WRITE_ACTIONS.has(action)) return null

  const slug =
    typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : undefined
  const title =
    (typeof payload.title === 'string' && payload.title.trim()) ||
    (typeof payload.name === 'string' && payload.name.trim()) ||
    slug ||
    id
  const version =
    typeof payload.version === 'number' && Number.isFinite(payload.version)
      ? payload.version
      : undefined
  const rawPrevVersion =
    typeof payload.previousVersion === 'number' && Number.isFinite(payload.previousVersion)
      ? payload.previousVersion
      : undefined
  const previousVersion =
    rawPrevVersion ??
    (UPDATE_ROLLBACK_ACTIONS.has(action) && version !== undefined && version > 1
      ? version - 1
      : undefined)
  const scope =
    typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : undefined
  const projectId =
    typeof payload.projectId === 'string' && payload.projectId.trim()
      ? payload.projectId.trim()
      : undefined
  const projectName =
    typeof payload.projectName === 'string' && payload.projectName.trim()
      ? payload.projectName.trim()
      : undefined
  const status =
    typeof payload.status === 'string' && payload.status.trim() ? payload.status.trim() : undefined

  const isNewlyCreated = action === 'add' || action === 'create'
  const isRollbackableUpdate = UPDATE_ROLLBACK_ACTIONS.has(action)
  const canUndo = isNewlyCreated || isRollbackableUpdate

  return {
    kind,
    id,
    slug,
    title,
    action,
    version,
    ...(previousVersion !== undefined ? { previousVersion } : {}),
    scope,
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    status,
    undoable: payload.undoable !== false && canUndo
  }
}
