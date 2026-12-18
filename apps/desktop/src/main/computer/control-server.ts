import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  buildComputerUseInstructions,
  COMPUTER_ERROR_HTTP_STATUS,
  COMPUTER_TOOL_BY_NAME,
  COMPUTER_TOOL_DEFINITIONS,
  type ComputerToolName
} from '../../shared/computer-tools.js'
import { getInlineScreenshotImage, type InlineScreenshotImage } from './sidecar-manager.js'
import {
  ComputerControlError,
  type ComputerControlConnectionInfo,
  type ComputerControlTarget,
  type ComputerMcpConfig,
  type ComputerObserveParams
} from './types.js'

export interface ComputerMcpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface ComputerMcpToolDefinition {
  name: ComputerToolName
  description: string
  inputSchema: Record<string, unknown>
  annotations: ComputerMcpToolAnnotations
}

const OBSERVE_PROPERTIES: Record<string, unknown> = {
  app: {
    type: 'string',
    description:
      'Target application bundleId (preferred, e.g. "com.google.Chrome"), display name, or "pid:N".'
  },
  windowId: {
    type: 'integer',
    minimum: 0,
    maximum: 0xffffffff,
    description: 'Optional 32-bit unsigned window ID from computer_list_windows (mutually exclusive with windowIndex).'
  },
  windowIndex: {
    type: 'number',
    description: 'Optional 0-based window index from computer_list_windows (mutually exclusive with windowId).'
  },
  session: {
    type: 'string',
    description: 'Optional diff-cache namespace (mutually exclusive with worktree).'
  },
  worktree: {
    type: 'string',
    description: 'Optional worktree diff-cache namespace (mutually exclusive with session).'
  },
  restoreWindow: {
    type: 'boolean',
    description:
      'Bring or restore target window to foreground. NEVER set true autonomously without explicit user consent.'
  },
  treeDiff: {
    type: 'boolean',
    description: 'Return compact accessibility tree diff against previous snapshot (default true on actions, false on get_app_state).'
  },
  noScreenshot: {
    type: 'boolean',
    description: 'Skip window screenshot capture for faster observation.'
  },
  screenshotFormat: {
    type: 'string',
    enum: ['png', 'jpeg'],
    description: 'Screenshot image format (default png).'
  },
  screenshotScale: {
    type: 'number',
    description: 'Optional maximum screenshot scale (> 0).'
  },
  screenshotMaxEdge: {
    type: 'number',
    description: 'Optional maximum screenshot edge in pixels.'
  }
}

const COMPUTER_TOOL_SCHEMAS: Record<
  ComputerToolName,
  { description: string; inputSchema: Record<string, unknown> }
> = {
  computer_capabilities: {
    description:
      'Query TBoat\'s built-in macOS Computer Use helper capabilities (background input, ScreenCaptureKit, remote accessibility, supported actions).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  computer_permissions: {
    description:
      'Check macOS Accessibility and Screen Recording permissions for TBoat\'s built-in macOS Computer Use helper.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          enum: ['accessibility', 'screenshots'],
          description: 'Optional specific permission pane to inspect.'
        },
        prompt: {
          type: 'boolean',
          description: 'Request macOS system permission prompt if not granted.'
        },
        skipGranted: {
          type: 'boolean',
          description: 'Skip prompting if already granted.'
        }
      },
      additionalProperties: false
    }
  },
  computer_list_apps: {
    description:
      'List running desktop applications via TBoat\'s built-in macOS Computer Use runtime (returns display name, bundleId, and pid).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  computer_list_windows: {
    description:
      'List windows belonging to a running application with windowId, index, title, bounds, and minimized/offscreen state.',
    inputSchema: {
      type: 'object',
      properties: {
        app: OBSERVE_PROPERTIES.app
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_get_app_state: {
    description:
      'Inspect an external app window via TBoat\'s built-in macOS Computer Use runtime: returns its structured accessibility tree (with sparse numeric element indexes) and optional window screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        rootElementIndex: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based parent elementIndex to drill into when snapshot was truncated.'
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter retaining matching elements and their ancestor chain.'
        },
        maxElements: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum number of matching elements to display.'
        }
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_screenshot: {
    description:
      'Capture a visual screenshot of an application window, save it to disk, and return metadata (including coordinate scale) plus an inline image block.',
    inputSchema: {
      type: 'object',
      properties: {
        app: OBSERVE_PROPERTIES.app,
        windowId: OBSERVE_PROPERTIES.windowId,
        windowIndex: OBSERVE_PROPERTIES.windowIndex,
        restoreWindow: OBSERVE_PROPERTIES.restoreWindow,
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Image format (default png).'
        },
        screenshotFormat: OBSERVE_PROPERTIES.screenshotFormat,
        screenshotScale: OBSERVE_PROPERTIES.screenshotScale,
        screenshotMaxEdge: OBSERVE_PROPERTIES.screenshotMaxEdge
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_wait: {
    description:
      'Poll an app window until text appears, matching elements are all enabled, or a window title matches (default 10s, max 120s).',
    inputSchema: {
      type: 'object',
      properties: {
        app: OBSERVE_PROPERTIES.app,
        windowId: OBSERVE_PROPERTIES.windowId,
        windowIndex: OBSERVE_PROPERTIES.windowIndex,
        session: OBSERVE_PROPERTIES.session,
        worktree: OBSERVE_PROPERTIES.worktree,
        text: {
          type: 'string',
          description: 'Wait until at least one element matches this case-insensitive text.'
        },
        enabled: {
          type: 'string',
          description: 'Wait until matching elements exist and none of them are disabled.'
        },
        windowTitle: {
          type: 'string',
          description: 'Wait until a window title matches this substring (cannot be combined with windowId/windowIndex).'
        },
        timeoutMs: {
          type: 'number',
          description: 'Wait timeout in milliseconds (default 10000, max 120000).'
        },
        maxElements: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum number of matched elements to return in the filtered tree.'
        }
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_launch_app: {
    description:
      'Launch a macOS application in the background by bundleId or app name without stealing focus (unless activate=true is explicitly requested by the user).',
    inputSchema: {
      type: 'object',
      properties: {
        app: OBSERVE_PROPERTIES.app,
        activate: {
          type: 'boolean',
          description: 'Bring launched app to foreground (default false; ask user before setting true).'
        }
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_click: {
    description:
      'Click a UI element by accessibility elementIndex (preferred) or window-local (x, y) point coordinates in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        elementIndex: {
          type: 'integer',
          minimum: 1,
          description: 'Sparse 1-based numeric element index from the latest computer_get_app_state.'
        },
        x: {
          type: 'number',
          description: 'Window-local X coordinate in points (screenshot_pixel_x / screenshot.scale).'
        },
        y: {
          type: 'number',
          description: 'Window-local Y coordinate in points (screenshot_pixel_y / screenshot.scale).'
        },
        clickCount: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'Click count 1-3 (default 1; 2 for double-click).'
        },
        mouseButton: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button (default left).'
        },
        modifiers: {
          type: 'string',
          description: 'Optional modifier chord (e.g. "Cmd", "Shift", "Cmd+Shift").'
        }
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_secondary_action: {
    description:
      'Invoke an advertised Accessibility secondary action name on an element by elementIndex.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        elementIndex: {
          type: 'integer',
          minimum: 1,
          description: 'Target 1-based element index.'
        },
        action: {
          type: 'string',
          description: 'Advertised secondary action name from the element tree.'
        }
      },
      required: ['app', 'elementIndex', 'action'],
      additionalProperties: false
    }
  },
  computer_scroll: {
    description:
      'Scroll an app window or target element/coordinates in a cardinal direction.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.'
        },
        elementIndex: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based scrollable element index.'
        },
        x: {
          type: 'number',
          description: 'Optional window-local X coordinate.'
        },
        y: {
          type: 'number',
          description: 'Optional window-local Y coordinate.'
        },
        pages: {
          type: 'number',
          description: 'Optional scroll amount in pages (> 0).'
        }
      },
      required: ['app', 'direction'],
      additionalProperties: false
    }
  },
  computer_drag: {
    description:
      'Drag from one element/coordinate to another within an app window.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        fromElementIndex: { type: 'integer', minimum: 1, description: 'Source 1-based element index.' },
        toElementIndex: { type: 'integer', minimum: 1, description: 'Destination 1-based element index.' },
        fromX: { type: 'number', description: 'Source window-local X point.' },
        fromY: { type: 'number', description: 'Source window-local Y point.' },
        toX: { type: 'number', description: 'Destination window-local X point.' },
        toY: { type: 'number', description: 'Destination window-local Y point.' }
      },
      required: ['app'],
      additionalProperties: false
    }
  },
  computer_type_text: {
    description:
      'Type text into the focused element or directly into a specific elementIndex.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        text: { type: 'string', description: 'Text to insert or type.' },
        elementIndex: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based element index to insert text into via AX without changing focus.'
        }
      },
      required: ['app', 'text'],
      additionalProperties: false
    }
  },
  computer_press_key: {
    description:
      'Press a single keyboard key (e.g. Return, Escape, Tab, ArrowDown) in the target app window.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        key: { type: 'string', description: 'Single key name to press.' },
        allowSystemShortcut: {
          type: 'boolean',
          description: 'Explicit override for blocked system shortcuts (default false).'
        }
      },
      required: ['app', 'key'],
      additionalProperties: false
    }
  },
  computer_hotkey: {
    description:
      'Send a keyboard shortcut chord (at least one modifier + key, e.g. Cmd+L, CmdOrCtrl+K, Cmd++). System-destructive shortcuts are blocked by default.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        key: { type: 'string', description: 'Modifier chord (e.g. "Cmd+C", "CmdOrCtrl+F").' },
        allowSystemShortcut: {
          type: 'boolean',
          description: 'Explicit override for blocked system shortcuts like Cmd+Q (default false).'
        }
      },
      required: ['app', 'key'],
      additionalProperties: false
    }
  },
  computer_paste_text: {
    description:
      'Paste text into the currently focused element of the target app window via clipboard (max 256 KB).',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        text: { type: 'string', description: 'Text payload to paste.' }
      },
      required: ['app', 'text'],
      additionalProperties: false
    }
  },
  computer_set_value: {
    description:
      'Semantically set the value of an editable field, popup button, or <select> element by elementIndex with readback verification.',
    inputSchema: {
      type: 'object',
      properties: {
        ...OBSERVE_PROPERTIES,
        elementIndex: { type: 'integer', minimum: 1, description: 'Target 1-based element index.' },
        value: { type: 'string', description: 'Value to set (empty string clears the field).' }
      },
      required: ['app', 'elementIndex', 'value'],
      additionalProperties: false
    }
  }
}

export const COMPUTER_MCP_TOOLS: ComputerMcpToolDefinition[] = COMPUTER_TOOL_DEFINITIONS.map(
  (def) => {
    const spec = COMPUTER_TOOL_SCHEMAS[def.name]
    return {
      name: def.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: {
        readOnlyHint: def.readOnly,
        destructiveHint: def.destructive,
        idempotentHint: def.readOnly,
        openWorldHint: !def.readOnly
      }
    }
  }
)

export interface ComputerControlServerOptions {
  target: ComputerControlTarget
  isEnabled?: () => boolean
  token?: string
  serverVersion?: string
  binDir?: string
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

function requireArgsObject(value: unknown, label = 'args'): Record<string, unknown> {
  if (value === undefined) return {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new ComputerControlError('invalid_argument', `Argument "${label}" must be a JSON object.`)
}

function requireStringArg(args: Record<string, unknown>, field: string): string {
  const val = args[field]
  if (typeof val !== 'string' || !val.trim()) {
    throw new ComputerControlError(
      'invalid_argument',
      `Missing or invalid required string argument "${field}".`
    )
  }
  return val
}

function requireRawStringArg(args: Record<string, unknown>, field: string): string {
  const val = args[field]
  if (typeof val !== 'string') {
    throw new ComputerControlError(
      'invalid_argument',
      `Missing or invalid required string argument "${field}".`
    )
  }
  return val
}

function requirePositiveIntArg(args: Record<string, unknown>, field: string): number {
  const val = args[field]
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new ComputerControlError(
      'invalid_argument',
      `Missing or invalid required positive integer argument "${field}" (>= 1).`
    )
  }
  return val
}

function optionalStringArg(args: Record<string, unknown>, field: string): string | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'string' || !val.trim()) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a non-empty string.`
    )
  }
  return val
}

function optionalEnumArg<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'string' || !allowed.includes(val as T)) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be one of: ${allowed.map((v) => `"${v}"`).join(', ')}.`
    )
  }
  return val as T
}

function requireEnumArg<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T {
  const val = args[field]
  if (typeof val !== 'string' || !allowed.includes(val as T)) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be one of: ${allowed.map((v) => `"${v}"`).join(', ')}.`
    )
  }
  return val as T
}

function optionalNumberArg(args: Record<string, unknown>, field: string): number | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a finite number.`
    )
  }
  return val
}

function optionalNonNegIntArg(args: Record<string, unknown>, field: string): number | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a non-negative integer.`
    )
  }
  return val
}

const MAX_WINDOW_ID = 0xffffffff

function optionalWindowIdArg(args: Record<string, unknown>, field = 'windowId'): number | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > MAX_WINDOW_ID) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a 32-bit unsigned integer (0..${MAX_WINDOW_ID}).`
    )
  }
  return val
}

function optionalPositiveIntArg(args: Record<string, unknown>, field: string): number | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a positive integer (>= 1).`
    )
  }
  return val
}

function optionalBooleanArg(args: Record<string, unknown>, field: string): boolean | undefined {
  const val = args[field]
  if (val === undefined) return undefined
  if (typeof val !== 'boolean') {
    throw new ComputerControlError('invalid_argument', `Argument "${field}" must be a boolean.`)
  }
  return val
}

function parseObserveArgs(args: Record<string, unknown>): ComputerObserveParams {
  return {
    app: requireStringArg(args, 'app'),
    windowId: optionalWindowIdArg(args, 'windowId'),
    windowIndex: optionalNonNegIntArg(args, 'windowIndex'),
    session: optionalStringArg(args, 'session'),
    worktree: optionalStringArg(args, 'worktree'),
    restoreWindow: optionalBooleanArg(args, 'restoreWindow'),
    treeDiff: optionalBooleanArg(args, 'treeDiff'),
    noScreenshot: optionalBooleanArg(args, 'noScreenshot'),
    screenshotFormat: optionalEnumArg(args, 'screenshotFormat', ['png', 'jpeg'] as const),
    screenshotScale: optionalNumberArg(args, 'screenshotScale'),
    screenshotMaxEdge: optionalPositiveIntArg(args, 'screenshotMaxEdge')
  }
}

function statusCodeForError(err: ComputerControlError): number {
  return COMPUTER_ERROR_HTTP_STATUS[err.code] ?? 500
}

function extractInlineImageAndSanitize(
  toolName: string,
  result: unknown
): { sanitized: unknown; inlineImage: InlineScreenshotImage | null } {
  let inlineImage = getInlineScreenshotImage(result)

  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { sanitized: result, inlineImage }
  }

  const obj = result as Record<string, unknown>

  if (toolName === 'computer_screenshot') {
    const rawBase64 =
      typeof obj.base64 === 'string' && obj.base64.length > 0
        ? obj.base64
        : typeof obj.data === 'string' && obj.data.length > 0
          ? obj.data
          : null
    const mimeType: 'image/png' | 'image/jpeg' =
      obj.mimeType === 'image/jpeg' || obj.format === 'jpeg' ? 'image/jpeg' : 'image/png'
    if (!inlineImage && rawBase64) {
      inlineImage = { data: rawBase64, mimeType }
    }
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'base64' || k === 'data') continue
      rest[k] = v
    }
    return { sanitized: rest, inlineImage }
  }

  if (obj.screenshot && typeof obj.screenshot === 'object' && !Array.isArray(obj.screenshot)) {
    const shot = obj.screenshot as Record<string, unknown>
    const rawBase64 =
      typeof shot.base64 === 'string' && shot.base64.length > 0
        ? shot.base64
        : typeof shot.data === 'string' && shot.data.length > 0
          ? shot.data
          : null
    const mimeType: 'image/png' | 'image/jpeg' =
      shot.mimeType === 'image/jpeg' || shot.format === 'jpeg' ? 'image/jpeg' : 'image/png'
    if (!inlineImage && rawBase64) {
      inlineImage = { data: rawBase64, mimeType }
    }
    if ('base64' in shot || 'data' in shot) {
      const cleanedShot: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(shot)) {
        if (k === 'base64' || k === 'data') continue
        cleanedShot[k] = v
      }
      if (rawBase64) cleanedShot.dataOmitted = true
      return {
        sanitized: { ...obj, screenshot: cleanedShot },
        inlineImage
      }
    }
  }

  return { sanitized: result, inlineImage }
}

function isOptionsObject(
  value: ComputerControlTarget | ComputerControlServerOptions
): value is ComputerControlServerOptions {
  return (
    typeof value === 'object' &&
    value !== null &&
    'target' in value &&
    typeof (value as ComputerControlServerOptions).target === 'object'
  )
}

export class ComputerControlServer {
  private readonly target: ComputerControlTarget
  private readonly isEnabledFn: () => boolean
  private readonly bearerToken: string
  private readonly tokenDigest: Buffer
  private readonly serverVersion: string
  private binDir?: string
  private readonly sessions = new Set<string>()
  private readonly readOnlyFreezeCounts = new Map<string, number>()
  private server: http.Server | null = null
  private connectionInfo: ComputerControlConnectionInfo | null = null

  constructor(
    target: ComputerControlTarget,
    options?: Omit<ComputerControlServerOptions, 'target'>
  )
  constructor(options: ComputerControlServerOptions)
  constructor(
    targetOrOptions: ComputerControlTarget | ComputerControlServerOptions,
    maybeOptions?: Omit<ComputerControlServerOptions, 'target'>
  ) {
    const opts: ComputerControlServerOptions = isOptionsObject(targetOrOptions)
      ? targetOrOptions
      : { target: targetOrOptions, ...(maybeOptions ?? {}) }

    this.target = opts.target
    this.isEnabledFn = opts.isEnabled ?? (() => true)
    this.bearerToken = opts.token?.trim() || randomBytes(32).toString('hex')
    this.tokenDigest = sha256Buffer(this.bearerToken)
    this.serverVersion = opts.serverVersion ?? '1.0.0'
    this.binDir = opts.binDir
  }

  setBinDir(binDir?: string): void {
    this.binDir = binDir
  }

  getConnectionInfo(): ComputerControlConnectionInfo | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null
  }

  getMcpConfig(sessionId?: string, binDirOverride?: string): ComputerMcpConfig | null {
    if (!this.connectionInfo) return null
    const trimmedSession = sessionId?.trim()
    const mcpUrl = trimmedSession
      ? `${this.connectionInfo.mcpUrl}?session=${encodeURIComponent(trimmedSession)}`
      : this.connectionInfo.mcpUrl
    const effectiveBinDir = binDirOverride ?? this.binDir
    return {
      mcpUrl,
      baseUrl: this.connectionInfo.baseUrl,
      token: this.connectionInfo.token,
      ...(effectiveBinDir ? { binDir: effectiveBinDir } : {}),
      ...(trimmedSession ? { sessionId: trimmedSession } : {})
    }
  }

  public isReadOnlyFrozen(sessionId?: string | null): boolean {
    if ((this.readOnlyFreezeCounts.get('*') ?? 0) > 0) return true
    if (sessionId) {
      return (this.readOnlyFreezeCounts.get(sessionId) ?? 0) > 0
    }
    return false
  }

  /**
   * Ref-counted hard read-only freeze for Computer Use.
   * When `sessionId` is supplied, freezes ONLY that session's mutating tools without blocking
   * unrelated active foreground sessions; omit `sessionId` for a global freeze (`'*'`).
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

  async start(): Promise<ComputerControlConnectionInfo> {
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
      throw new Error('Failed to bind ComputerControlServer to 127.0.0.1.')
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
    const presented = match[1]!.trim()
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
        { 'WWW-Authenticate': 'Bearer realm="tboat-computer"' }
      )
      return
    }

    try {
      if (pathname === '/api/computer/health' && method === 'GET') {
        this.writeJson(res, 200, {
          ok: true,
          server: 'tboat-computer',
          version: this.serverVersion,
          enabled: Boolean(this.isEnabledFn()),
          toolCount: COMPUTER_MCP_TOOLS.length,
          timestamp: Date.now()
        })
        return
      }

      if (pathname === '/api/computer/tools' && method === 'GET') {
        this.writeJson(res, 200, {
          ok: true,
          tools: COMPUTER_MCP_TOOLS
        })
        return
      }

      if (pathname === '/api/computer/call' && method === 'POST') {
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
        this.writeJson(
          res,
          405,
          { ok: false, error: `Method ${method} not allowed.` },
          { Allow: 'POST, DELETE' }
        )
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
        code: 'invalid_argument',
        error: 'Request body must include a non-empty "tool" string.'
      })
      return
    }
    const headerCaller =
      typeof req.headers['x-tboat-caller-id'] === 'string' && req.headers['x-tboat-caller-id'].trim()
        ? req.headers['x-tboat-caller-id'].trim()
        : null
    const headerSession =
      typeof req.headers['x-tboat-computer-session'] === 'string' &&
      req.headers['x-tboat-computer-session'].trim()
        ? req.headers['x-tboat-computer-session'].trim()
        : null
    const bodySession =
      typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null
    const effectiveSessionId = callerSessionId || bodySession || headerSession
    const bodyCaller =
      typeof body.callerId === 'string' && body.callerId.trim() ? body.callerId.trim() : null
    const callerId = bodyCaller || headerCaller || effectiveSessionId || 'rest-default'

    try {
      const args = requireArgsObject(body.args, 'args')
      const result = await this.dispatchTool(tool, args, callerId, effectiveSessionId)
      this.writeJson(res, 200, { ok: true, tool, result })
    } catch (err) {
      if (err instanceof ComputerControlError) {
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
        code: 'computer_internal_error',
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
    const headerSession =
      typeof req.headers['x-tboat-computer-session'] === 'string' &&
      req.headers['x-tboat-computer-session'].trim()
        ? req.headers['x-tboat-computer-session'].trim()
        : null
    const effectiveSessionId = callerSessionId || headerSession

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
          headerCaller || effectiveSessionId || incomingSessionId || 'mcp-default',
          incomingSessionId,
          effectiveSessionId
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
      headerCaller || effectiveSessionId || incomingSessionId || 'mcp-default',
      incomingSessionId,
      effectiveSessionId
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
              name: 'tboat-computer',
              version: this.serverVersion
            },
            instructions: buildComputerUseInstructions()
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
            tools: COMPUTER_MCP_TOOLS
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
      try {
        const toolArgs = requireArgsObject(params.arguments, 'arguments')
        const result = await this.dispatchTool(toolName, toolArgs, callerId, callerSessionId)
        const { sanitized, inlineImage } = extractInlineImageAndSanitize(toolName, result)
        const content: Array<Record<string, unknown>> = [
          { type: 'text', text: JSON.stringify(sanitized, null, 2) }
        ]
        if (inlineImage) {
          content.push({
            type: 'image',
            data: inlineImage.data,
            mimeType: inlineImage.mimeType,
            annotations: { audience: ['assistant'] }
          })
        }
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: { content }
          }
        }
      } catch (err) {
        const errorPayload =
          err instanceof ComputerControlError
            ? {
                ok: false,
                code: err.code,
                error: err.message,
                ...(err.details ? { details: err.details } : {})
              }
            : {
                ok: false,
                code: 'computer_internal_error',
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
    if (!this.isEnabledFn()) {
      throw new ComputerControlError(
        'computer_disabled',
        'Computer Use is disabled in TBoat settings.'
      )
    }

    if (this.isReadOnlyFrozen(callerSessionId)) {
      const canonical =
        tool in COMPUTER_TOOL_BY_NAME
          ? COMPUTER_TOOL_BY_NAME[tool as ComputerToolName]
          : undefined
      if (!canonical || !canonical.readOnly) {
        throw new ComputerControlError(
          'computer_read_only_frozen',
          `Computer Use tool "${tool}" is frozen during read-only extraction.`
        )
      }
    }

    switch (tool) {
      case 'computer_capabilities':
        return await this.target.capabilities(callerId)

      case 'computer_permissions': {
        return await this.target.permissions(
          {
            id: optionalEnumArg(args, 'id', ['accessibility', 'screenshots'] as const),
            prompt: optionalBooleanArg(args, 'prompt'),
            skipGranted: optionalBooleanArg(args, 'skipGranted')
          },
          callerId
        )
      }

      case 'computer_list_apps':
        return await this.target.listApps(callerId)

      case 'computer_launch_app':
        return await this.target.launchApp(
          {
            app: requireStringArg(args, 'app'),
            activate: optionalBooleanArg(args, 'activate')
          },
          callerId
        )

      case 'computer_list_windows':
        return await this.target.listWindows(
          {
            app: requireStringArg(args, 'app')
          },
          callerId
        )

      case 'computer_get_app_state':
        return await this.target.getAppState(
          {
            ...parseObserveArgs(args),
            rootElementIndex: optionalPositiveIntArg(args, 'rootElementIndex'),
            query: optionalStringArg(args, 'query'),
            maxElements: optionalPositiveIntArg(args, 'maxElements')
          },
          callerId
        )

      case 'computer_screenshot': {
        const screenshotFormat = optionalEnumArg(args, 'screenshotFormat', ['png', 'jpeg'] as const)
        const legacyFormat = optionalEnumArg(args, 'format', ['png', 'jpeg'] as const)
        if (
          screenshotFormat !== undefined &&
          legacyFormat !== undefined &&
          screenshotFormat !== legacyFormat
        ) {
          throw new ComputerControlError(
            'invalid_argument',
            'Arguments "screenshotFormat" and "format" disagree.'
          )
        }
        const format = screenshotFormat ?? legacyFormat ?? 'png'
        return await this.target.screenshot(
          {
            app: requireStringArg(args, 'app'),
            windowId: optionalWindowIdArg(args, 'windowId'),
            windowIndex: optionalNonNegIntArg(args, 'windowIndex'),
            restoreWindow: optionalBooleanArg(args, 'restoreWindow'),
            format,
            screenshotFormat: format,
            screenshotScale: optionalNumberArg(args, 'screenshotScale'),
            screenshotMaxEdge: optionalPositiveIntArg(args, 'screenshotMaxEdge')
          },
          callerId
        )
      }

      case 'computer_wait':
        return await this.target.wait(
          {
            app: requireStringArg(args, 'app'),
            windowId: optionalWindowIdArg(args, 'windowId'),
            windowIndex: optionalNonNegIntArg(args, 'windowIndex'),
            session: optionalStringArg(args, 'session'),
            worktree: optionalStringArg(args, 'worktree'),
            text: optionalStringArg(args, 'text'),
            enabled: optionalStringArg(args, 'enabled'),
            windowTitle: optionalStringArg(args, 'windowTitle'),
            timeoutMs: optionalNumberArg(args, 'timeoutMs'),
            maxElements: optionalPositiveIntArg(args, 'maxElements')
          },
          callerId
        )

      case 'computer_click': {
        return await this.target.click(
          {
            ...parseObserveArgs(args),
            elementIndex: optionalPositiveIntArg(args, 'elementIndex'),
            x: optionalNumberArg(args, 'x'),
            y: optionalNumberArg(args, 'y'),
            clickCount: optionalPositiveIntArg(args, 'clickCount'),
            mouseButton: optionalEnumArg(args, 'mouseButton', ['left', 'right', 'middle'] as const),
            modifiers: optionalStringArg(args, 'modifiers')
          },
          callerId
        )
      }

      case 'computer_secondary_action':
        return await this.target.performSecondaryAction(
          {
            ...parseObserveArgs(args),
            elementIndex: requirePositiveIntArg(args, 'elementIndex'),
            action: requireStringArg(args, 'action')
          },
          callerId
        )

      case 'computer_scroll': {
        return await this.target.scroll(
          {
            ...parseObserveArgs(args),
            direction: requireEnumArg(args, 'direction', ['up', 'down', 'left', 'right'] as const),
            elementIndex: optionalPositiveIntArg(args, 'elementIndex'),
            x: optionalNumberArg(args, 'x'),
            y: optionalNumberArg(args, 'y'),
            pages: optionalNumberArg(args, 'pages')
          },
          callerId
        )
      }

      case 'computer_drag':
        return await this.target.drag(
          {
            ...parseObserveArgs(args),
            fromElementIndex: optionalPositiveIntArg(args, 'fromElementIndex'),
            toElementIndex: optionalPositiveIntArg(args, 'toElementIndex'),
            fromX: optionalNumberArg(args, 'fromX'),
            fromY: optionalNumberArg(args, 'fromY'),
            toX: optionalNumberArg(args, 'toX'),
            toY: optionalNumberArg(args, 'toY')
          },
          callerId
        )

      case 'computer_type_text':
        return await this.target.typeText(
          {
            ...parseObserveArgs(args),
            text: requireRawStringArg(args, 'text'),
            elementIndex: optionalPositiveIntArg(args, 'elementIndex')
          },
          callerId
        )

      case 'computer_press_key':
        return await this.target.pressKey(
          {
            ...parseObserveArgs(args),
            key: requireStringArg(args, 'key'),
            allowSystemShortcut: optionalBooleanArg(args, 'allowSystemShortcut')
          },
          callerId
        )

      case 'computer_hotkey':
        return await this.target.hotkey(
          {
            ...parseObserveArgs(args),
            key: requireStringArg(args, 'key'),
            allowSystemShortcut: optionalBooleanArg(args, 'allowSystemShortcut')
          },
          callerId
        )

      case 'computer_paste_text':
        return await this.target.pasteText(
          {
            ...parseObserveArgs(args),
            text: requireRawStringArg(args, 'text')
          },
          callerId
        )

      case 'computer_set_value':
        return await this.target.setValue(
          {
            ...parseObserveArgs(args),
            elementIndex: requirePositiveIntArg(args, 'elementIndex'),
            value: requireRawStringArg(args, 'value')
          },
          callerId
        )

      default:
        throw new ComputerControlError('computer_unknown_tool', `Unknown computer tool: ${tool}`)
    }
  }
}
