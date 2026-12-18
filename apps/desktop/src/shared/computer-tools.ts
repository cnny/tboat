/**
 * Single canonical source of truth for TBoat Computer Use tools, server matching,
 * error codes, HTTP status mapping, macOS minimum version checks, and MCP config.
 *
 * Pure TypeScript (no Node-only imports) so it can be imported across main, preload,
 * renderer, and test codebases.
 */

export const COMPUTER_TOOL_DEFINITIONS = [
  // ─── 7 Read-Only Tools ──────────────────────────────────────────────────
  {
    name: 'computer_capabilities',
    action: 'capabilities',
    readOnly: true,
    destructive: false,
    cliCommand: 'capabilities',
    i18nKey: 'chat.tools.computer.capabilities',
    defaultLabel: 'Check Capabilities'
  },
  {
    name: 'computer_permissions',
    action: 'permissions',
    readOnly: true,
    destructive: false,
    cliCommand: 'permissions',
    i18nKey: 'chat.tools.computer.permissions',
    defaultLabel: 'Check Permissions'
  },
  {
    name: 'computer_list_apps',
    action: 'list_apps',
    readOnly: true,
    destructive: false,
    cliCommand: 'list-apps',
    i18nKey: 'chat.tools.computer.list_apps',
    defaultLabel: 'List Apps'
  },
  {
    name: 'computer_list_windows',
    action: 'list_windows',
    readOnly: true,
    destructive: false,
    cliCommand: 'list-windows',
    i18nKey: 'chat.tools.computer.list_windows',
    defaultLabel: 'List Windows'
  },
  {
    name: 'computer_get_app_state',
    action: 'get_app_state',
    readOnly: true,
    destructive: false,
    cliCommand: 'get-app-state',
    i18nKey: 'chat.tools.computer.get_app_state',
    defaultLabel: 'Inspect UI Tree'
  },
  {
    name: 'computer_screenshot',
    action: 'screenshot',
    readOnly: true,
    destructive: false,
    cliCommand: 'screenshot',
    i18nKey: 'chat.tools.computer.screenshot',
    defaultLabel: 'Capture Screenshot'
  },
  {
    name: 'computer_wait',
    action: 'wait',
    readOnly: true,
    destructive: false,
    cliCommand: 'wait',
    i18nKey: 'chat.tools.computer.wait',
    defaultLabel: 'Wait for UI'
  },
  // ─── 10 Mutating Tools ──────────────────────────────────────────────────
  {
    name: 'computer_launch_app',
    action: 'launch_app',
    readOnly: false,
    destructive: false,
    cliCommand: 'launch-app',
    i18nKey: 'chat.tools.computer.launch_app',
    defaultLabel: 'Launch App'
  },
  {
    name: 'computer_click',
    action: 'click',
    readOnly: false,
    destructive: false,
    cliCommand: 'click',
    i18nKey: 'chat.tools.computer.click',
    defaultLabel: 'Click Element'
  },
  {
    name: 'computer_secondary_action',
    action: 'secondary_action',
    readOnly: false,
    destructive: false,
    cliCommand: 'perform-secondary-action',
    i18nKey: 'chat.tools.computer.secondary_action',
    defaultLabel: 'Secondary Action'
  },
  {
    name: 'computer_scroll',
    action: 'scroll',
    readOnly: false,
    destructive: false,
    cliCommand: 'scroll',
    i18nKey: 'chat.tools.computer.scroll',
    defaultLabel: 'Scroll Window'
  },
  {
    name: 'computer_drag',
    action: 'drag',
    readOnly: false,
    destructive: false,
    cliCommand: 'drag',
    i18nKey: 'chat.tools.computer.drag',
    defaultLabel: 'Drag Element'
  },
  {
    name: 'computer_type_text',
    action: 'type_text',
    readOnly: false,
    destructive: false,
    cliCommand: 'type-text',
    i18nKey: 'chat.tools.computer.type_text',
    defaultLabel: 'Type Text'
  },
  {
    name: 'computer_press_key',
    action: 'press_key',
    readOnly: false,
    destructive: false,
    cliCommand: 'press-key',
    i18nKey: 'chat.tools.computer.press_key',
    defaultLabel: 'Press Key'
  },
  {
    name: 'computer_hotkey',
    action: 'hotkey',
    readOnly: false,
    destructive: false,
    cliCommand: 'hotkey',
    i18nKey: 'chat.tools.computer.hotkey',
    defaultLabel: 'Send Hotkey'
  },
  {
    name: 'computer_paste_text',
    action: 'paste_text',
    readOnly: false,
    destructive: false,
    cliCommand: 'paste-text',
    i18nKey: 'chat.tools.computer.paste_text',
    defaultLabel: 'Paste Text'
  },
  {
    name: 'computer_set_value',
    action: 'set_value',
    readOnly: false,
    destructive: false,
    cliCommand: 'set-value',
    i18nKey: 'chat.tools.computer.set_value',
    defaultLabel: 'Set Value'
  }
] as const

export type ComputerToolDefinition = (typeof COMPUTER_TOOL_DEFINITIONS)[number]
export type ComputerToolName = ComputerToolDefinition['name']
export type ComputerToolAction = ComputerToolDefinition['action']
export type ComputerToolI18nKey = ComputerToolDefinition['i18nKey']

export const COMPUTER_TOOL_NAMES: readonly ComputerToolName[] = COMPUTER_TOOL_DEFINITIONS.map(
  (def) => def.name
)

export const COMPUTER_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(COMPUTER_TOOL_NAMES)

export const COMPUTER_TOOL_BY_NAME: Readonly<Record<ComputerToolName, ComputerToolDefinition>> =
  Object.fromEntries(COMPUTER_TOOL_DEFINITIONS.map((def) => [def.name, def])) as Record<
    ComputerToolName,
    ComputerToolDefinition
  >

export const COMPUTER_TOOL_BY_ACTION: Readonly<Record<ComputerToolAction, ComputerToolDefinition>> =
  Object.fromEntries(COMPUTER_TOOL_DEFINITIONS.map((def) => [def.action, def])) as Record<
    ComputerToolAction,
    ComputerToolDefinition
  >

export const SAFE_COMPUTER_READ_TOOLS: ReadonlySet<string> = new Set<string>(
  COMPUTER_TOOL_DEFINITIONS.filter((def) => def.readOnly).map((def) => def.name)
)

export const MUTATING_COMPUTER_TOOLS: ReadonlySet<string> = new Set<string>(
  COMPUTER_TOOL_DEFINITIONS.filter((def) => !def.readOnly).map((def) => def.name)
)

// ─── Server & Structured Tool Identifier Matching ──────────────────────────

export const COMPUTER_SERVER_RE = /^tboat[-_]computer$/i

/**
 * Matches ONLY anchored structured MCP tool identifiers explicitly prefixed with
 * the `tboat-computer` / `tboat_computer` server name (e.g.
 * `mcp_tboat-computer_computer_click`, `mcp__tboat_computer__computer_click`,
 * `tboat_computer.computer_click`, `tboat-computer:computer_list_apps`).
 * Never matches free-form shell commands or file paths.
 */
export const PREFIXED_COMPUTER_MCP_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/))?tboat[-_]computer(?:__|_|:|\/|\.|-)+([a-z0-9_]+)$/i

export interface ParsedPrefixedComputerMcpTool {
  rawToolName: string
  canonicalName: ComputerToolName | null
}

export function isComputerServerName(server: string | null | undefined): boolean {
  if (typeof server !== 'string') return false
  return COMPUTER_SERVER_RE.test(server.trim())
}

export function isCanonicalComputerToolName(
  name: string | null | undefined
): name is ComputerToolName {
  if (typeof name !== 'string') return false
  return COMPUTER_TOOL_NAME_SET.has(name.trim().toLowerCase())
}

/**
 * Parses an explicitly `tboat[-_]computer`-prefixed structured tool name.
 * Returns `{ rawToolName, canonicalName }` when prefixed with `tboat[-_]computer`,
 * where `canonicalName` is null if the tool name is not one of the 17 canonical tools
 * (allowing security gates to recognize unknown `tboat-computer` calls and fail closed).
 */
export function parsePrefixedComputerMcpTool(
  rawName: string | null | undefined
): ParsedPrefixedComputerMcpTool | null {
  if (typeof rawName !== 'string') return null
  const trimmed = rawName.trim()
  if (!trimmed) return null
  const match = PREFIXED_COMPUTER_MCP_TOOL_RE.exec(trimmed)
  if (!match?.[1]) return null
  const rawToolName = match[1].toLowerCase()
  return {
    rawToolName,
    canonicalName: COMPUTER_TOOL_NAME_SET.has(rawToolName)
      ? (rawToolName as ComputerToolName)
      : null
  }
}

/**
 * Resolves a structured tool identifier to one of the 17 canonical `computer_*` tool names.
 * Accepts ONLY:
 * - An exact canonical `computer_*` tool name (e.g. `computer_click`), or
 * - An explicitly `tboat[-_]computer`-prefixed canonical `computer_*` tool name
 *   (e.g. `mcp_tboat-computer_computer_click`, `tboat_computer__computer_click`,
 *   `tboat_computer.computer_click`).
 *
 * NEVER matches unanchored substrings, free-form command strings, file paths, or
 * non-canonical/phantom tool names.
 */
export function resolveCanonicalComputerToolName(
  rawName: string | null | undefined
): ComputerToolName | null {
  if (typeof rawName !== 'string') return null
  const trimmed = rawName.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (COMPUTER_TOOL_NAME_SET.has(lower)) {
    return lower as ComputerToolName
  }
  const prefixed = parsePrefixedComputerMcpTool(trimmed)
  return prefixed?.canonicalName ?? null
}

/**
 * Formats a clean, canonical structured title for a Computer Use tool call.
 * Renderer UI resolves localized 12-locale verbs via `def.i18nKey`; this title serves
 * as a consistent fallback and approval-card label without per-adapter hardcoded maps.
 */
export function formatComputerToolTitle(
  toolNameOrDef: ComputerToolName | ComputerToolDefinition | null | undefined,
  detail?: string | null
): string {
  const def =
    typeof toolNameOrDef === 'string'
      ? COMPUTER_TOOL_BY_NAME[toolNameOrDef]
      : (toolNameOrDef ?? undefined)
  const prefix = 'Computer Use'
  if (!def) return prefix
  const trimmedDetail = detail?.trim()
  if (trimmedDetail) {
    const shortDetail =
      trimmedDetail.length > 48 ? `${trimmedDetail.slice(0, 48)}…` : trimmedDetail
    return `${prefix} · ${def.defaultLabel} (${shortDetail})`
  }
  return `${prefix} · ${def.defaultLabel}`
}

// ─── Canonical Error Codes & HTTP Statuses ─────────────────────────────────

export const COMPUTER_ERROR_HTTP_STATUS = {
  // 403 Forbidden
  computer_disabled: 403,
  computer_read_only_frozen: 403,
  app_blocked: 403,
  system_shortcut_blocked: 403,
  permission_denied: 403,
  // 404 Not Found
  app_not_found: 404,
  window_not_found: 404,
  element_not_found: 404,
  computer_unknown_tool: 404,
  // 408 Request Timeout
  action_timeout: 408,
  wait_timeout: 408,
  runtime_timeout: 408,
  // 409 Conflict
  window_stale: 409,
  window_not_focused: 409,
  background_unavailable: 409,
  verification_failed: 409,
  screen_locked: 409,
  // 503 Service Unavailable
  helper_unavailable: 503,
  helper_crashed: 503,
  provider_incompatible: 503,
  unsupported_capability: 503,
  // 400 Bad Request
  invalid_argument: 400,
  element_not_clickable: 400,
  element_not_enabled: 400,
  action_not_supported: 400,
  value_not_settable: 400,
  app_launch_failed: 400,
  screenshot_failed: 400,
  accessibility_error: 400,
  // 500 Internal Server Error
  computer_internal_error: 500
} as const

export type ComputerControlErrorCode = keyof typeof COMPUTER_ERROR_HTTP_STATUS

export const KNOWN_COMPUTER_ERROR_CODES: ReadonlySet<string> = new Set<string>(
  Object.keys(COMPUTER_ERROR_HTTP_STATUS)
)

export function getComputerErrorHttpStatus(code: ComputerControlErrorCode): number {
  return COMPUTER_ERROR_HTTP_STATUS[code] ?? 500
}

// ─── macOS Minimum Version Support ─────────────────────────────────────────

export const COMPUTER_USE_MIN_MACOS_VERSION = '13.4'
export const COMPUTER_USE_MIN_DARWIN_MAJOR = 22
export const COMPUTER_USE_MIN_DARWIN_MINOR = 5

/**
 * Returns true when the given Darwin `os.release()` string corresponds to
 * macOS 13.4+ (Darwin kernel >= 22.5).
 */
export function isSupportedMacOsDarwinRelease(release: string): boolean {
  if (typeof release !== 'string') return false
  const match = /^(\d+)(?:\.(\d+))?/.exec(release.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = match[2] !== undefined ? Number(match[2]) : 0
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false
  return (
    major > COMPUTER_USE_MIN_DARWIN_MAJOR ||
    (major === COMPUTER_USE_MIN_DARWIN_MAJOR && minor >= COMPUTER_USE_MIN_DARWIN_MINOR)
  )
}

// ─── Canonical Computer MCP Config ─────────────────────────────────────────

export interface ComputerMcpConfig {
  mcpUrl: string
  baseUrl: string
  token: string
  binDir?: string
  sessionId?: string
}

// ─── Canonical Computer Use Instructions ───────────────────────────────────

/**
 * Single canonical instruction block for TBoat's built-in macOS Computer Use runtime.
 * Shared verbatim by BOTH:
 * - `ComputerControlServer` MCP `InitializeResult.instructions` (delivered on fresh AND resumed sessions), and
 * - `engine.ts` `buildStaticSessionStartComputerGuidance()` (wrapped in `<tboat_computer_tools>` at SessionStart).
 */
export function buildComputerUseInstructions(): string {
  return [
    'TBoat provides built-in macOS Computer Use MCP tools (`computer_*` via the `tboat_computer` / `tboat-computer` runtime) to inspect and drive external local GUI apps in the background:',
    '- Authoritative Self-Contained Runtime: This connected `tboat_computer` MCP server (`computer_*` tools and `tboat-computer` CLI) is self-contained and is the sole authoritative desktop GUI automation runtime inside TBoat, superseding any external or third-party desktop-control / computer-use skills or host-IDE CLIs (which belong to separate apps and do not share TBoat\'s helper or macOS TCC permissions). When `computer_*` tools are available, call them directly — do NOT load or read external desktop/computer-use `SKILL.md` guides or invoke external host-IDE CLIs to look up instructions, check permissions, or drive local GUI apps.',
    '- Scope: Use `browser_*` for TBoat\'s built-in embedded browser. Use `computer_*` ONLY for external local GUI windows (Chrome, Edge, Safari, Slack, Finder, native macOS apps, Electron/webviews). Prefer programmatic paths (shell, fs, git, HTTP, CLIs) whenever they can complete the task.',
    '- Discover & Observe: Check permissions/capabilities with `computer_permissions` / `computer_capabilities` if needed. Call `computer_list_apps` (prefer `bundleId`, e.g. `com.google.Chrome`, not website names like "Gmail") and `computer_list_windows` (prefer `windowId`, else `windowIndex`). Start apps with `computer_launch_app` (never `open -a`). Read UI state with `computer_get_app_state`; element indexes are sparse and go stale after scrolling/navigation/re-renders — always use indexes from the latest response.',
    '- Cheap Reads & Waiting: Action responses default to `treeDiff` (`~` changed, `-` removed ranges, or no-change). Filter large trees with `query` + `maxElements`; if `truncation.truncated` is true, drill into the parent via `computer_get_app_state` with `rootElementIndex`. Never `sleep` between actions — use `computer_wait` (`text`, `enabled`, `windowTitle`; default 10s, max 120s).',
    '- Semantic Actions & Verification: Prefer semantic AX actions (`computer_set_value` for fields/popups/`<select>`, `computer_click` by `elementIndex`, `computer_secondary_action` only for advertised names). Always check `action.verification` and never report an `unverified` action as success: on `suspected_noop` (common on web/Electron buttons), capture a fresh `computer_screenshot` and retry once with window-local coordinates (`action_x = px / screenshot.scale`, `action_y = py / screenshot.scale`); on `text_mismatch`, inspect state/screenshot before retyping; on `scroll_direction_mismatch`, check `action.scrollPosition` first. For external browsers, navigate via `computer_set_value` on the address bar + `computer_press_key` (`Return`), verify `focusedElementId` before typing in web forms, and prefer `computer_paste_text` for long bodies.',
    '- Background-First & Safety Consent: All actions run in the background by default without stealing focus. NEVER pass `restoreWindow: true` or `activate: true` autonomously (not to recover from errors, observe, or take unoccluded screenshots) — stop and ask the user first. Even if the user explicitly approves `restoreWindow: true` for one specific step (e.g. a drag or native popup), NEVER keep `restoreWindow: true` sticky across subsequent `computer_get_app_state`, `computer_set_value`, or other background-capable calls — return to background mode (`restoreWindow: false`, or omit it) immediately on the next step. Never submit forms, send messages, buy, delete, change account settings, or expose secrets without explicit user instruction.'
  ].join('\n')
}
