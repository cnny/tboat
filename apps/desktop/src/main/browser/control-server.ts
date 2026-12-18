import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  BrowserConsoleEntry,
  BrowserNetworkEntry,
  BrowserTabInfo
} from '../../shared/types.js'
import type { PageViewportInfo } from './page-scripts.js'

export type BrowserControlErrorCode =
  | 'browser_no_tab'
  | 'browser_tab_not_found'
  | 'browser_stale_ref'
  | 'browser_element_not_interactable'
  | 'browser_element_not_found'
  | 'browser_expected_url_mismatch'
  | 'browser_unsafe_url'
  | 'browser_timeout'
  | 'browser_eval_error'
  | 'browser_invalid_args'
  | 'browser_unknown_tool'
  | 'browser_read_only_frozen'

export class BrowserControlError extends Error {
  readonly code: BrowserControlErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: BrowserControlErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'BrowserControlError'
    this.code = code
    this.details = details
  }
}

export interface BrowserEffects {
  settled: boolean
  loading: boolean
  url: string
  title: string
  loadError?: string | null
  consoleErrors?: string[]
  newTabs?: Array<{ id: string; url: string; title: string }>
}

export interface AiListTabsResult {
  tabs: BrowserTabInfo[]
  activeTabId: string | null
  preferredTabId: string | null
}

export interface AiOpenUrlArgs {
  url: string
  newTab?: boolean
  activate?: boolean
}

export interface AiOpenUrlResult {
  tabId: string
  url: string
  title: string
  created: boolean
  effects: BrowserEffects
}

export interface AiNavigateArgs {
  url: string
  tabId?: string
}

export interface AiNavigateResult {
  tabId: string
  url: string
  title: string
  effects: BrowserEffects
}

export interface AiHistoryNavArgs {
  tabId?: string
}

export interface AiHistoryNavResult {
  tabId: string
  navigated: boolean
  url: string
  title: string
  effects: BrowserEffects
}

export interface AiReloadArgs {
  tabId?: string
  ignoreCache?: boolean
}

export interface AiReloadResult {
  tabId: string
  url: string
  title: string
  effects: BrowserEffects
}

export interface AiSnapshotArgs {
  tabId?: string
  selector?: string
  interactiveOnly?: boolean
  compact?: boolean
  maxLength?: number
  delta?: boolean
  includeUrls?: boolean
}

export interface AiSnapshotResult {
  tabId: string
  url: string
  title: string
  revision: number
  gen: number
  delta: boolean
  unchanged: boolean
  snapshot: string
  refCount: number
  clickableFallbackCount: number
  truncated: boolean
  viewport: PageViewportInfo
}

export interface AiScreenshotArgs {
  tabId?: string
  format?: 'png' | 'jpeg'
  quality?: number
}

export interface AiScreenshotResult {
  tabId: string
  path: string
  base64: string
  mimeType: 'image/png' | 'image/jpeg'
  width: number
  height: number
  url: string
  title: string
}

export interface AiClickArgs {
  tabId?: string
  ref?: string
  selector?: string
  x?: number
  y?: number
  doubleClick?: boolean
  button?: 'left' | 'middle' | 'right'
  expectUrl?: string
}

export interface AiClickResult {
  tabId: string
  clicked: {
    x: number
    y: number
    ref?: string
    selector?: string
    button: 'left' | 'middle' | 'right'
    doubleClick: boolean
  }
  effects: BrowserEffects
}

export interface AiFillArgs {
  tabId?: string
  ref?: string
  selector?: string
  value: string
  clear?: boolean
  submit?: boolean
  expectUrl?: string
}

export interface AiFillResult {
  tabId: string
  filled: boolean
  submitted: boolean
  effects: BrowserEffects
}

export interface AiTypeArgs {
  tabId?: string
  text: string
  ref?: string
  selector?: string
  delayMs?: number
  submit?: boolean
  expectUrl?: string
}

export interface AiTypeResult {
  tabId: string
  typedLength: number
  submitted: boolean
  effects: BrowserEffects
}

export interface AiPressArgs {
  tabId?: string
  key: string
  modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>
  ref?: string
  selector?: string
}

export interface AiPressResult {
  tabId: string
  key: string
  effects: BrowserEffects
}

export interface AiSelectArgs {
  tabId?: string
  ref?: string
  selector?: string
  value?: string
  label?: string
  index?: number
}

export interface AiSelectResult {
  tabId: string
  selected: {
    value: string
    label: string
  }
  effects: BrowserEffects
}

export interface AiHoverArgs {
  tabId?: string
  ref?: string
  selector?: string
  x?: number
  y?: number
}

export interface AiHoverResult {
  tabId: string
  hovered: {
    x: number
    y: number
  }
  effects: BrowserEffects
}

export interface AiScrollArgs {
  tabId?: string
  ref?: string
  selector?: string
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom'
  amount?: number
  x?: number
  y?: number
}

export interface AiScrollResult {
  tabId: string
  scrollX: number
  scrollY: number
  scrollWidth: number
  scrollHeight: number
  viewportWidth: number
  viewportHeight: number
  effects: BrowserEffects
}

export interface AiWaitArgs {
  tabId?: string
  text?: string
  selector?: string
  url?: string
  loadState?: 'loading' | 'interactive' | 'complete'
  timeoutMs?: number
}

export interface AiWaitResult {
  tabId: string
  matched: boolean
  elapsedMs: number
  url: string
  title: string
  readyState: string
}

export interface AiEvalArgs {
  tabId?: string
  expression: string
  awaitPromise?: boolean
}

export interface AiEvalResult {
  tabId: string
  value: unknown
  type: string
  url: string
  title: string
}

export interface AiGetTextArgs {
  tabId?: string
  ref?: string
  selector?: string
  maxLength?: number
}

export interface AiGetTextResult {
  tabId: string
  text: string
  length: number
  truncated: boolean
  url: string
  title: string
}

export interface AiConsoleArgs {
  tabId?: string
  limit?: number
  level?: BrowserConsoleEntry['level']
  clear?: boolean
}

export interface AiConsoleResult {
  tabId: string
  entries: BrowserConsoleEntry[]
  total: number
}

export interface AiNetworkArgs {
  tabId?: string
  limit?: number
  status?: number
  failedOnly?: boolean
  urlIncludes?: string
  clear?: boolean
}

export interface AiNetworkResult {
  tabId: string
  entries: BrowserNetworkEntry[]
  total: number
}

export interface BrowserControlTarget {
  aiListTabs(callerId?: string): Promise<AiListTabsResult>
  aiOpenUrl(args: AiOpenUrlArgs, callerId?: string): Promise<AiOpenUrlResult>
  aiNavigate(args: AiNavigateArgs, callerId?: string): Promise<AiNavigateResult>
  aiBack(args?: AiHistoryNavArgs, callerId?: string): Promise<AiHistoryNavResult>
  aiForward(args?: AiHistoryNavArgs, callerId?: string): Promise<AiHistoryNavResult>
  aiReload(args?: AiReloadArgs, callerId?: string): Promise<AiReloadResult>
  aiSnapshot(args?: AiSnapshotArgs, callerId?: string): Promise<AiSnapshotResult>
  aiScreenshot(args?: AiScreenshotArgs, callerId?: string): Promise<AiScreenshotResult>
  aiClick(args: AiClickArgs, callerId?: string): Promise<AiClickResult>
  aiFill(args: AiFillArgs, callerId?: string): Promise<AiFillResult>
  aiType(args: AiTypeArgs, callerId?: string): Promise<AiTypeResult>
  aiPress(args: AiPressArgs, callerId?: string): Promise<AiPressResult>
  aiSelect(args: AiSelectArgs, callerId?: string): Promise<AiSelectResult>
  aiHover(args: AiHoverArgs, callerId?: string): Promise<AiHoverResult>
  aiScroll(args?: AiScrollArgs, callerId?: string): Promise<AiScrollResult>
  aiWait(args?: AiWaitArgs, callerId?: string): Promise<AiWaitResult>
  aiEval(args: AiEvalArgs, callerId?: string): Promise<AiEvalResult>
  aiGetText(args?: AiGetTextArgs, callerId?: string): Promise<AiGetTextResult>
  aiConsole(args?: AiConsoleArgs, callerId?: string): Promise<AiConsoleResult>
  aiNetwork(args?: AiNetworkArgs, callerId?: string): Promise<AiNetworkResult>
}

export interface BrowserMcpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface BrowserMcpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: BrowserMcpToolAnnotations
}

const READ_ONLY_TOOL_ANNOTATIONS: BrowserMcpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
}

const INTERACTION_TOOL_ANNOTATIONS: BrowserMcpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
}

export const BROWSER_MCP_TOOLS: BrowserMcpToolDefinition[] = [
  {
    name: 'browser_tabs',
    description: 'List open tabs in the TBoat built-in browser along with the active and preferred tab IDs.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_open_url',
    description:
      'Open a URL in the TBoat built-in browser without changing panel visibility. Reuses the preferred or active tab unless newTab is true or no tab exists.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open (e.g. http://localhost:3000 or https://example.com).' },
        newTab: { type: 'boolean', description: 'Open in a new tab instead of reusing the current tab.' },
        activate: { type: 'boolean', description: 'Activate the tab (default true).' }
      },
      required: ['url'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_navigate',
    description: 'Navigate a browser tab to a URL (auto-creating a tab if none exists).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL to navigate to.' },
        tabId: { type: 'string', description: 'Optional tab ID. Omit to use recent caller-affinity or active tab.' }
      },
      required: ['url'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_back',
    description: 'Navigate backward in browser tab history.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_forward',
    description: 'Navigate forward in browser tab history.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_reload',
    description: 'Reload the current page in a browser tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ignoreCache: { type: 'boolean', description: 'Perform a hard reload ignoring cache.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_snapshot',
    description:
      'Capture a structured ARIA/DOM accessibility snapshot with @eN element refs and additional clickable CSS selectors. Use delta=true for compact incremental diffs.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        selector: { type: 'string', description: 'Optional CSS selector to scope the snapshot.' },
        interactiveOnly: { type: 'boolean', description: 'Include only interactive elements with @eN refs.' },
        compact: { type: 'boolean', description: 'Omit empty structural wrappers (default true).' },
        delta: { type: 'boolean', description: 'Return only a compact line diff compared to the previous snapshot.' },
        includeUrls: { type: 'boolean', description: 'Include href attributes on link elements.' },
        maxLength: { type: 'number', description: 'Maximum output length in characters (default 40000).' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a visual screenshot of the browser tab, save it to disk, and return both image metadata and an inline image block.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png).' },
        quality: { type: 'number', description: 'JPEG quality 1-100 (default 85).' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_click',
    description:
      'Click an element by @eN ref, CSS selector, or viewport (x, y) coordinates. Returns post-action settle effects.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. @e1).' },
        selector: { type: 'string', description: 'CSS selector to click.' },
        x: { type: 'number', description: 'Viewport X coordinate in CSS pixels.' },
        y: { type: 'number', description: 'Viewport Y coordinate in CSS pixels.' },
        doubleClick: { type: 'boolean', description: 'Send a double-click.' },
        button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default left).' },
        expectUrl: { type: 'string', description: 'Optional URL guard; fails if current page URL does not match.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_fill',
    description:
      'Fill text into an input, textarea, or contenteditable element by @eN ref or CSS selector (React/Vue-safe).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. @e2).' },
        selector: { type: 'string', description: 'CSS selector of input element.' },
        value: { type: 'string', description: 'Text value to set.' },
        clear: { type: 'boolean', description: 'Replace existing value (default true).' },
        submit: { type: 'boolean', description: 'Press Enter / submit enclosing form after filling.' },
        expectUrl: { type: 'string', description: 'Optional URL guard.' }
      },
      required: ['value'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_type',
    description: 'Type text into the focused element or a specified @eN ref / CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        text: { type: 'string', description: 'Text to type.' },
        ref: { type: 'string', description: 'Optional @eN ref to click/focus first.' },
        selector: { type: 'string', description: 'Optional CSS selector to click/focus first.' },
        delayMs: { type: 'number', description: 'Optional delay between characters in milliseconds.' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        expectUrl: { type: 'string', description: 'Optional URL guard.' }
      },
      required: ['text'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_press',
    description: 'Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown, a) with optional modifiers.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        key: { type: 'string', description: 'Key name to press.' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['shift', 'control', 'alt', 'meta'] },
          description: 'Optional modifier keys.'
        },
        ref: { type: 'string', description: 'Optional @eN ref to focus first.' },
        selector: { type: 'string', description: 'Optional CSS selector to focus first.' }
      },
      required: ['key'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_select',
    description: 'Select an option inside a <select> element by value, label, or index.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector of <select> element.' },
        value: { type: 'string', description: 'Option value attribute to select.' },
        label: { type: 'string', description: 'Visible option label text to select.' },
        index: { type: 'number', description: 'Zero-based option index to select.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_hover',
    description: 'Hover the pointer over an element (@eN ref or CSS selector) or viewport (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Element ref from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector to hover.' },
        x: { type: 'number', description: 'Viewport X coordinate.' },
        y: { type: 'number', description: 'Viewport Y coordinate.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page or a target scrollable element.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Optional @eN ref of scrollable container.' },
        selector: { type: 'string', description: 'Optional CSS selector of scrollable container.' },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right', 'top', 'bottom'],
          description: 'Scroll direction (default down).'
        },
        amount: { type: 'number', description: 'Scroll delta in pixels.' },
        x: { type: 'number', description: 'Absolute horizontal scroll offset.' },
        y: { type: 'number', description: 'Absolute vertical scroll offset.' }
      },
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_wait',
    description: 'Wait for page text, a visible CSS selector, a URL match, or a document load state.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        text: { type: 'string', description: 'Wait until text appears in the visible page body.' },
        selector: { type: 'string', description: 'Wait until CSS selector matches a visible element.' },
        url: { type: 'string', description: 'Wait until URL matches or contains this string.' },
        loadState: {
          type: 'string',
          enum: ['loading', 'interactive', 'complete'],
          description: 'Wait for document readyState.'
        },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 10000, max 60000).' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the active page context and return its JSON-safe result.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        expression: { type: 'string', description: 'JavaScript expression or function body to evaluate.' },
        awaitPromise: { type: 'boolean', description: 'Await returned Promises (default true).' }
      },
      required: ['expression'],
      additionalProperties: false
    },
    annotations: INTERACTION_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_get_text',
    description: 'Extract visible text from the page body or a specific @eN ref / CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        ref: { type: 'string', description: 'Optional @eN ref.' },
        selector: { type: 'string', description: 'Optional CSS selector.' },
        maxLength: { type: 'number', description: 'Maximum characters to return (default 40000).' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_console',
    description: 'Read captured browser console messages for a tab, with optional level filtering and clear.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        limit: { type: 'number', description: 'Maximum entries to return (default 100).' },
        level: {
          type: 'string',
          enum: ['log', 'info', 'warn', 'error', 'debug'],
          description: 'Optional console level filter.'
        },
        clear: { type: 'boolean', description: 'Clear console buffer after reading.' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'browser_network',
    description: 'Read captured browser network requests/responses for a tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Optional tab ID.' },
        limit: { type: 'number', description: 'Maximum entries to return (default 100).' },
        status: { type: 'number', description: 'Optional HTTP status code filter.' },
        failedOnly: { type: 'boolean', description: 'Return only failed or HTTP >= 400 requests.' },
        urlIncludes: { type: 'string', description: 'Optional URL substring filter.' },
        clear: { type: 'boolean', description: 'Clear network buffer after reading.' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  }
]

export interface BrowserControlConnectionInfo {
  baseUrl: string
  mcpUrl: string
  token: string
}

export interface BrowserControlServerOptions {
  target: BrowserControlTarget
  token?: string
  serverVersion?: string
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
const MAX_BODY_BYTES = 4 * 1024 * 1024

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function requireStringArg(args: Record<string, unknown>, field: string): string {
  const val = args[field]
  if (typeof val !== 'string' || !val.trim()) {
    throw new BrowserControlError('browser_invalid_args', `Missing or invalid required string argument "${field}".`)
  }
  return val
}

function optionalStringArg(args: Record<string, unknown>, field: string): string | undefined {
  const val = args[field]
  return typeof val === 'string' && val.length > 0 ? val : undefined
}

function optionalNumberArg(args: Record<string, unknown>, field: string): number | undefined {
  const val = args[field]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function optionalBooleanArg(args: Record<string, unknown>, field: string): boolean | undefined {
  const val = args[field]
  return typeof val === 'boolean' ? val : undefined
}

function statusCodeForError(err: BrowserControlError): number {
  switch (err.code) {
    case 'browser_no_tab':
    case 'browser_tab_not_found':
    case 'browser_element_not_found':
    case 'browser_unknown_tool':
      return 404
    case 'browser_stale_ref':
    case 'browser_expected_url_mismatch':
      return 409
    case 'browser_read_only_frozen':
      return 403
    case 'browser_timeout':
      return 408
    case 'browser_unsafe_url':
    case 'browser_element_not_interactable':
    case 'browser_invalid_args':
    case 'browser_eval_error':
    default:
      return 400
  }
}

export class BrowserControlServer {
  private readonly target: BrowserControlTarget
  private readonly bearerToken: string
  private readonly tokenDigest: Buffer
  private readonly serverVersion: string
  private readonly sessions = new Set<string>()
  private readonly readOnlyFreezeCounts = new Map<string, number>()
  private server: http.Server | null = null
  private connectionInfo: BrowserControlConnectionInfo | null = null

  constructor(options: BrowserControlServerOptions) {
    this.target = options.target
    this.bearerToken = options.token?.trim() || randomBytes(32).toString('hex')
    this.tokenDigest = sha256Buffer(this.bearerToken)
    this.serverVersion = options.serverVersion ?? '1.0.0'
  }

  getConnectionInfo(): BrowserControlConnectionInfo | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null
  }

  public isReadOnlyFrozen(sessionId?: string | null): boolean {
    if ((this.readOnlyFreezeCounts.get('*') ?? 0) > 0) return true
    if (sessionId) {
      return (this.readOnlyFreezeCounts.get(sessionId) ?? 0) > 0
    }
    return false
  }

  /**
   * Ref-counted hard read-only freeze for the embedded browser control server.
   * When `sessionId` is supplied, freezes ONLY that extracting session's browser MCP calls
   * without blocking unrelated active foreground sessions; omit `sessionId` for a global freeze (`'*'`).
   */
  public async withReadOnlyFreeze<T>(fn: () => Promise<T>, sessionId?: string): Promise<T> {
    const key = sessionId?.trim() || '*'
    const prev = this.readOnlyFreezeCounts.get(key) ?? 0
    this.readOnlyFreezeCounts.set(key, prev + 1)
    try {
      return await fn()
    } finally {
      const next = (this.readOnlyFreezeCounts.get(key) ?? 1) - 1
      if (next <= 0) this.readOnlyFreezeCounts.delete(key)
      else this.readOnlyFreezeCounts.set(key, next)
    }
  }

  async start(): Promise<BrowserControlConnectionInfo> {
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
      throw new Error('Failed to bind BrowserControlServer to 127.0.0.1.')
    }

    const baseUrl = `http://127.0.0.1:${addr.port}`
    this.server = server
    this.connectionInfo = {
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      token: this.bearerToken
    }
    return { ...this.connectionInfo }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.connectionInfo = null
    this.sessions.clear()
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

  private verifyAuthorization(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return false
    const presented = match[1].trim()
    if (!presented) return false
    return timingSafeEqual(sha256Buffer(presented), this.tokenDigest)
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
          reject(Object.assign(new Error('Request body exceeds 4MB limit.'), { statusCode: 413 }))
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
    let callerSessionId: string | null = null
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1')
      pathname = parsed.pathname
      callerSessionId = parsed.searchParams.get('session')?.trim() || null
    } catch {
      this.writeJson(res, 400, { ok: false, error: 'Malformed request URL.' })
      return
    }

    if (!this.verifyAuthorization(req)) {
      this.writeJson(
        res,
        401,
        { ok: false, code: 'unauthorized', error: 'Missing or invalid Bearer token.' },
        { 'WWW-Authenticate': 'Bearer realm="tboat-browser"' }
      )
      return
    }

    try {
      if (pathname === '/api/browser/health' && method === 'GET') {
        this.writeJson(res, 200, {
          ok: true,
          server: 'tboat-browser',
          version: this.serverVersion,
          toolCount: BROWSER_MCP_TOOLS.length,
          timestamp: Date.now()
        })
        return
      }

      if (pathname === '/api/browser/tools' && method === 'GET') {
        this.writeJson(res, 200, {
          ok: true,
          tools: BROWSER_MCP_TOOLS
        })
        return
      }

      if (pathname === '/api/browser/call' && method === 'POST') {
        await this.handleRestCall(req, res, callerSessionId)
        return
      }

      if (pathname === '/mcp') {
        if (method === 'POST') {
          await this.handleMcpPost(req, res, callerSessionId)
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

  private async handleRestCall(
    req: IncomingMessage,
    res: ServerResponse,
    callerSessionId: string | null = null
  ): Promise<void> {
    const body = asRecord(await this.readJsonBody(req))
    const tool = typeof body.tool === 'string' ? body.tool.trim() : ''
    if (!tool) {
      this.writeJson(res, 400, {
        ok: false,
        code: 'browser_invalid_args',
        error: 'Request body must include a non-empty "tool" string.'
      })
      return
    }
    const args = asRecord(body.args)
    const headerCaller = req.headers['x-tboat-caller-id']
    const callerId =
      (typeof body.callerId === 'string' && body.callerId.trim()) ||
      (typeof headerCaller === 'string' && headerCaller.trim()) ||
      'rest-default'
    const effectiveSessionId =
      callerSessionId ||
      (typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null)

    try {
      const result = await this.dispatchTool(tool, args, callerId, effectiveSessionId)
      this.writeJson(res, 200, { ok: true, tool, result })
    } catch (err) {
      if (err instanceof BrowserControlError) {
        this.writeJson(res, statusCodeForError(err), {
          ok: false,
          tool,
          code: err.code,
          error: err.message,
          ...(err.details ? { details: err.details } : {})
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      this.writeJson(res, 500, {
        ok: false,
        tool,
        code: 'browser_internal_error',
        error: message
      })
    }
  }

  private async handleMcpPost(
    req: IncomingMessage,
    res: ServerResponse,
    callerSessionId: string | null = null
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
    const headerCaller =
      typeof req.headers['x-tboat-caller-id'] === 'string' && req.headers['x-tboat-caller-id'].trim()
        ? req.headers['x-tboat-caller-id'].trim()
        : null

    const extraHeaders: Record<string, string> = {}
    const sessionIdForReply = (createdSessionId?: string) => {
      if (createdSessionId) {
        extraHeaders['Mcp-Session-Id'] = createdSessionId
      } else if (incomingSessionId) {
        extraHeaders['Mcp-Session-Id'] = incomingSessionId
      }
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
        const rpc = asRecord(item) as JsonRpcRequest
        const outcome = await this.processJsonRpcMessage(
          rpc,
          headerCaller || incomingSessionId || 'mcp-default',
          incomingSessionId,
          callerSessionId
        )
        sessionIdForReply(outcome.sessionId)
        if (outcome.response) {
          responses.push(outcome.response)
        }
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

    const rpc = payload as JsonRpcRequest
    const outcome = await this.processJsonRpcMessage(
      rpc,
      headerCaller || incomingSessionId || 'mcp-default',
      incomingSessionId,
      callerSessionId
    )
    sessionIdForReply(outcome.sessionId)
    if (!outcome.response) {
      res.writeHead(202, { 'Cache-Control': 'no-store', ...extraHeaders })
      res.end()
      return
    }
    this.writeJson(res, 200, outcome.response, extraHeaders)
  }

  private async processJsonRpcMessage(
    rpc: JsonRpcRequest,
    callerId: string,
    incomingSessionId: string | null,
    callerSessionId: string | null = null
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

    // Notifications (no id, or notifications/*)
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
              name: 'tboat-browser',
              version: this.serverVersion
            }
          }
        }
      }
    }

    if (method === 'ping') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: {}
        }
      }
    }

    if (method === 'tools/list') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: BROWSER_MCP_TOOLS
          }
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
        const result = await this.dispatchTool(toolName, toolArgs, callerId, callerSessionId)
        if (toolName === 'browser_screenshot') {
          const shot = result as AiScreenshotResult
          const meta = {
            tabId: shot.tabId,
            path: shot.path,
            mimeType: shot.mimeType,
            width: shot.width,
            height: shot.height,
            url: shot.url,
            title: shot.title
          }
          return {
            response: {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  { type: 'text', text: JSON.stringify(meta, null, 2) },
                  { type: 'image', data: shot.base64, mimeType: shot.mimeType }
                ]
              }
            }
          }
        }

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
          err instanceof BrowserControlError
            ? {
                ok: false,
                code: err.code,
                error: err.message,
                ...(err.details ? { details: err.details } : {})
              }
            : {
                ok: false,
                code: 'browser_internal_error',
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

  private async dispatchTool(
    tool: string,
    args: Record<string, unknown>,
    callerId: string,
    callerSessionId: string | null = null
  ): Promise<unknown> {
    if (this.isReadOnlyFrozen(callerSessionId)) {
      const def = BROWSER_MCP_TOOLS.find((t) => t.name === tool)
      if (!def || !def.annotations.readOnlyHint) {
        throw new BrowserControlError(
          'browser_read_only_frozen',
          `Browser tool "${tool}" is frozen during read-only knowledge extraction.`
        )
      }
    }
    switch (tool) {
      case 'browser_tabs':
        return await this.target.aiListTabs(callerId)

      case 'browser_open_url':
        return await this.target.aiOpenUrl(
          {
            url: requireStringArg(args, 'url'),
            newTab: optionalBooleanArg(args, 'newTab'),
            activate: optionalBooleanArg(args, 'activate')
          },
          callerId
        )

      case 'browser_navigate':
        return await this.target.aiNavigate(
          {
            url: requireStringArg(args, 'url'),
            tabId: optionalStringArg(args, 'tabId')
          },
          callerId
        )

      case 'browser_back':
        return await this.target.aiBack({ tabId: optionalStringArg(args, 'tabId') }, callerId)

      case 'browser_forward':
        return await this.target.aiForward({ tabId: optionalStringArg(args, 'tabId') }, callerId)

      case 'browser_reload':
        return await this.target.aiReload(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ignoreCache: optionalBooleanArg(args, 'ignoreCache')
          },
          callerId
        )

      case 'browser_snapshot':
        return await this.target.aiSnapshot(
          {
            tabId: optionalStringArg(args, 'tabId'),
            selector: optionalStringArg(args, 'selector'),
            interactiveOnly: optionalBooleanArg(args, 'interactiveOnly'),
            compact: optionalBooleanArg(args, 'compact'),
            maxLength: optionalNumberArg(args, 'maxLength'),
            delta: optionalBooleanArg(args, 'delta'),
            includeUrls: optionalBooleanArg(args, 'includeUrls')
          },
          callerId
        )

      case 'browser_screenshot': {
        const formatRaw = optionalStringArg(args, 'format')
        const format = formatRaw === 'jpeg' ? 'jpeg' : formatRaw === 'png' || !formatRaw ? 'png' : undefined
        if (!format) {
          throw new BrowserControlError('browser_invalid_args', 'format must be "png" or "jpeg".')
        }
        return await this.target.aiScreenshot(
          {
            tabId: optionalStringArg(args, 'tabId'),
            format,
            quality: optionalNumberArg(args, 'quality')
          },
          callerId
        )
      }

      case 'browser_click': {
        const buttonRaw = optionalStringArg(args, 'button')
        const button =
          buttonRaw === 'middle' || buttonRaw === 'right' || buttonRaw === 'left'
            ? buttonRaw
            : undefined
        return await this.target.aiClick(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            x: optionalNumberArg(args, 'x'),
            y: optionalNumberArg(args, 'y'),
            doubleClick: optionalBooleanArg(args, 'doubleClick'),
            button,
            expectUrl: optionalStringArg(args, 'expectUrl')
          },
          callerId
        )
      }

      case 'browser_fill': {
        if (typeof args.value !== 'string') {
          throw new BrowserControlError('browser_invalid_args', 'Argument "value" must be a string.')
        }
        return await this.target.aiFill(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            value: args.value,
            clear: optionalBooleanArg(args, 'clear'),
            submit: optionalBooleanArg(args, 'submit'),
            expectUrl: optionalStringArg(args, 'expectUrl')
          },
          callerId
        )
      }

      case 'browser_type': {
        if (typeof args.text !== 'string') {
          throw new BrowserControlError('browser_invalid_args', 'Argument "text" must be a string.')
        }
        return await this.target.aiType(
          {
            tabId: optionalStringArg(args, 'tabId'),
            text: args.text,
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            delayMs: optionalNumberArg(args, 'delayMs'),
            submit: optionalBooleanArg(args, 'submit'),
            expectUrl: optionalStringArg(args, 'expectUrl')
          },
          callerId
        )
      }

      case 'browser_press': {
        const modifiers = Array.isArray(args.modifiers)
          ? args.modifiers.filter(
              (m): m is 'shift' | 'control' | 'alt' | 'meta' =>
                m === 'shift' || m === 'control' || m === 'alt' || m === 'meta'
            )
          : undefined
        return await this.target.aiPress(
          {
            tabId: optionalStringArg(args, 'tabId'),
            key: requireStringArg(args, 'key'),
            modifiers,
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector')
          },
          callerId
        )
      }

      case 'browser_select':
        return await this.target.aiSelect(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            value: typeof args.value === 'string' ? args.value : undefined,
            label: typeof args.label === 'string' ? args.label : undefined,
            index: optionalNumberArg(args, 'index')
          },
          callerId
        )

      case 'browser_hover':
        return await this.target.aiHover(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            x: optionalNumberArg(args, 'x'),
            y: optionalNumberArg(args, 'y')
          },
          callerId
        )

      case 'browser_scroll': {
        const dirRaw = optionalStringArg(args, 'direction')
        const direction =
          dirRaw === 'up' ||
          dirRaw === 'down' ||
          dirRaw === 'left' ||
          dirRaw === 'right' ||
          dirRaw === 'top' ||
          dirRaw === 'bottom'
            ? dirRaw
            : undefined
        return await this.target.aiScroll(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            direction,
            amount: optionalNumberArg(args, 'amount'),
            x: optionalNumberArg(args, 'x'),
            y: optionalNumberArg(args, 'y')
          },
          callerId
        )
      }

      case 'browser_wait': {
        const loadRaw = optionalStringArg(args, 'loadState')
        const loadState =
          loadRaw === 'loading' || loadRaw === 'interactive' || loadRaw === 'complete'
            ? loadRaw
            : undefined
        return await this.target.aiWait(
          {
            tabId: optionalStringArg(args, 'tabId'),
            text: optionalStringArg(args, 'text'),
            selector: optionalStringArg(args, 'selector'),
            url: optionalStringArg(args, 'url'),
            loadState,
            timeoutMs: optionalNumberArg(args, 'timeoutMs')
          },
          callerId
        )
      }

      case 'browser_eval':
        return await this.target.aiEval(
          {
            tabId: optionalStringArg(args, 'tabId'),
            expression: requireStringArg(args, 'expression'),
            awaitPromise: optionalBooleanArg(args, 'awaitPromise')
          },
          callerId
        )

      case 'browser_get_text':
        return await this.target.aiGetText(
          {
            tabId: optionalStringArg(args, 'tabId'),
            ref: optionalStringArg(args, 'ref'),
            selector: optionalStringArg(args, 'selector'),
            maxLength: optionalNumberArg(args, 'maxLength')
          },
          callerId
        )

      case 'browser_console': {
        const levelRaw = optionalStringArg(args, 'level')
        const level =
          levelRaw === 'log' ||
          levelRaw === 'info' ||
          levelRaw === 'warn' ||
          levelRaw === 'error' ||
          levelRaw === 'debug'
            ? levelRaw
            : undefined
        return await this.target.aiConsole(
          {
            tabId: optionalStringArg(args, 'tabId'),
            limit: optionalNumberArg(args, 'limit'),
            level,
            clear: optionalBooleanArg(args, 'clear')
          },
          callerId
        )
      }

      case 'browser_network':
        return await this.target.aiNetwork(
          {
            tabId: optionalStringArg(args, 'tabId'),
            limit: optionalNumberArg(args, 'limit'),
            status: optionalNumberArg(args, 'status'),
            failedOnly: optionalBooleanArg(args, 'failedOnly'),
            urlIncludes: optionalStringArg(args, 'urlIncludes'),
            clear: optionalBooleanArg(args, 'clear')
          },
          callerId
        )

      default:
        throw new BrowserControlError('browser_unknown_tool', `Unknown browser tool: ${tool}`)
    }
  }
}
