import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMPUTER_USE_MIN_MACOS_VERSION,
  isSupportedMacOsDarwinRelease
} from '../../shared/computer-tools.js'
import {
  ComputerHelperClient,
  DEFAULT_HELPER_BUNDLE_ID,
  parsePermissionStatusJson,
  probeHelperPermissions,
  type ComputerHelperClientOptions
} from './client.js'
import {
  TreeDiffCache,
  filterTreeByQuery,
  findMatchingElements,
  isParsedElementDisabled
} from './tree-diff.js'
import {
  ComputerControlError,
  type ComputerActiveControl,
  type ComputerActionInfo,
  type ComputerActionResponse,
  type ComputerCapabilitiesSummary,
  type ComputerClickArgs,
  type ComputerControlTarget,
  type ComputerDragArgs,
  type ComputerGetAppStateArgs,
  type ComputerGetStatusOptions,
  type ComputerHandshakeResult,
  type ComputerHelperState,
  type ComputerHotkeyArgs,
  type ComputerLaunchAppArgs,
  type ComputerLaunchAppResult,
  type ComputerListAppsResult,
  type ComputerListWindowsArgs,
  type ComputerListWindowsResult,
  type ComputerObserveParams,
  type ComputerPasteTextArgs,
  type ComputerPermissionsArgs,
  type ComputerPermissionsResult,
  type ComputerPermissionsStatus,
  type ComputerPressKeyArgs,
  type ComputerScreenshotArgs,
  type ComputerScreenshotPayload,
  type ComputerScreenshotToolResult,
  type ComputerScrollArgs,
  type ComputerSecondaryActionArgs,
  type ComputerSetValueArgs,
  type ComputerSnapshotResponse,
  type ComputerStatusSnapshot,
  type ComputerTestConnectionResult,
  type ComputerTypeTextArgs,
  type ComputerWaitArgs,
  type ComputerWaitResult
} from './types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const COMPUTER_SCREENSHOT_DIR_NAME = 'tboat-computer-screenshots'
export const DEFAULT_WAIT_POLL_MS = 250
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000
export const MAX_WAIT_TIMEOUT_MS = 120_000
export const DEFAULT_ACTIVE_CONTROL_HOLD_MS = 7_000
export const MAX_PASTE_TEXT_BYTES = 256 * 1024
export const MAX_KEY_SPEC_LENGTH = 256
const SCREENSHOT_TTL_MS = 24 * 60 * 60 * 1000
const SCREENSHOT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000

const TRANSIENT_WAIT_ERROR_CODES = new Set<string>([
  'app_not_found',
  'window_not_found',
  'window_stale',
  'action_timeout',
  'runtime_timeout'
])

export interface InlineScreenshotImage {
  data: string
  mimeType: 'image/png' | 'image/jpeg'
}

const inlineScreenshotStore = new WeakMap<object, InlineScreenshotImage>()

export function getInlineScreenshotImage(result: unknown): InlineScreenshotImage | null {
  if (!result || typeof result !== 'object') return null
  return inlineScreenshotStore.get(result as object) ?? null
}

function attachInlineScreenshotImage(target: object, image: InlineScreenshotImage): void {
  inlineScreenshotStore.set(target, image)
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ParsedKeyChord {
  modifiers: string[]
  key: string
}

function normalizeModifierToken(token: string, platform: NodeJS.Platform): string | null {
  switch (token.trim().toLowerCase()) {
    case 'cmd':
    case 'command':
      return 'cmd'
    case 'cmdorctrl':
    case 'commandorcontrol':
      return platform === 'darwin' ? 'cmd' : 'ctrl'
    case 'meta':
    case 'super':
    case 'win':
      return platform === 'darwin' ? 'cmd' : 'win'
    case 'ctrl':
    case 'control':
      return 'ctrl'
    case 'alt':
    case 'option':
    case 'opt':
      return 'alt'
    case 'shift':
      return 'shift'
    case 'fn':
    case 'function':
      return 'fn'
    default:
      return null
  }
}

function normalizeKeyToken(token: string): string {
  const lowered = token.trim().toLowerCase()
  switch (lowered) {
    case 'esc':
      return 'escape'
    case 'delete':
    case 'del':
    case 'back_space':
    case 'bksp':
      return 'backspace'
    case 'ret':
    case 'enter':
      return 'return'
    default:
      return lowered
  }
}

export function parseKeyChord(raw: string, platform: NodeJS.Platform = process.platform): ParsedKeyChord {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_KEY_SPEC_LENGTH) {
    throw new ComputerControlError(
      'invalid_argument',
      `Key specification must be a non-empty string up to ${MAX_KEY_SPEC_LENGTH} characters.`
    )
  }

  let keyRaw: string
  let modTokens: string[]
  if (trimmed === '+') {
    keyRaw = '+'
    modTokens = []
  } else if (trimmed.length > 2 && trimmed.endsWith('++')) {
    keyRaw = '+'
    const prefix = trimmed.slice(0, -2)
    modTokens = prefix ? prefix.split('+') : []
  } else {
    const parts = trimmed.split('+')
    keyRaw = parts[parts.length - 1] ?? ''
    modTokens = parts.slice(0, -1)
  }

  const key = normalizeKeyToken(keyRaw)
  if (!key) {
    throw new ComputerControlError('invalid_argument', `Invalid key specification "${raw}".`)
  }

  const modSet = new Set<string>()
  for (const modToken of modTokens) {
    const norm = normalizeModifierToken(modToken, platform)
    if (!norm) {
      throw new ComputerControlError(
        'invalid_argument',
        `Unknown modifier "${modToken}" in key specification "${raw}".`
      )
    }
    modSet.add(norm)
  }

  return {
    modifiers: Array.from(modSet).sort(),
    key
  }
}

const LINUX_BLOCKED_KEYSYMS = new Set([
  'poweroff',
  'powerdown',
  'logoff',
  'sleep',
  'suspend',
  'hibernate',
  'standby',
  'screensaver',
  'terminate_server',
  'xf86poweroff',
  'xf86powerdown',
  'xf86logoff',
  'xf86sleep',
  'xf86suspend',
  'xf86hibernate',
  'xf86standby',
  'xf86screensaver',
  'xf86switch_vt_1',
  'xf86switch_vt_2',
  'xf86switch_vt_3',
  'xf86switch_vt_4',
  'xf86switch_vt_5',
  'xf86switch_vt_6',
  'xf86switch_vt_7',
  'xf86switch_vt_8',
  'xf86switch_vt_9',
  'xf86switch_vt_10',
  'xf86switch_vt_11',
  'xf86switch_vt_12',
  'switch_vt_1',
  'switch_vt_2',
  'switch_vt_3',
  'switch_vt_4',
  'switch_vt_5',
  'switch_vt_6',
  'switch_vt_7',
  'switch_vt_8',
  'switch_vt_9',
  'switch_vt_10',
  'switch_vt_11',
  'switch_vt_12'
])

/**
 * Checks Orca's system-shortcut blocklist (#30 §2.8).
 * Returns a human-readable reason string if blocked, or null if allowed.
 */
export function getBlockedSystemShortcutReason(
  rawSpec: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const { modifiers, key } = parseKeyChord(rawSpec, platform)
  const chord = modifiers.length > 0 ? `${modifiers.join('+')}+${key}` : key

  if (platform === 'darwin') {
    switch (chord) {
      case 'cmd+q':
        return 'Cmd+Q quits the application.'
      case 'cmd+ctrl+q':
        return 'Cmd+Ctrl+Q locks the macOS screen.'
      case 'cmd+shift+q':
        return 'Cmd+Shift+Q logs out the macOS session.'
      case 'alt+cmd+shift+q':
        return 'Cmd+Alt+Shift+Q logs out the macOS session immediately without confirmation.'
      case 'alt+cmd+escape':
        return 'Cmd+Alt+Escape opens macOS Force Quit.'
      case 'alt+cmd+shift+escape':
        return 'Cmd+Alt+Shift+Escape force-quits the active application immediately.'
      case 'cmd+shift+backspace':
        return 'Cmd+Shift+Backspace / Cmd+Shift+Delete empties Trash.'
      case 'alt+cmd+shift+backspace':
        return 'Cmd+Alt+Shift+Backspace / Cmd+Alt+Shift+Delete empties Trash immediately without confirmation.'
      default:
        return null
    }
  }

  if (platform === 'win32') {
    switch (chord) {
      case 'alt+f4':
        return 'Alt+F4 closes the active window.'
      case 'win+l':
        return 'Win+L locks Windows.'
      case 'ctrl+shift+escape':
        return 'Ctrl+Shift+Escape opens Task Manager.'
      default:
        return null
    }
  }

  // Linux blocklist (#30 §2.8)
  if (/^(?:0x[0-9a-f]+|\d{3,})$/i.test(key) || LINUX_BLOCKED_KEYSYMS.has(key)) {
    return `Key "${key}" is blocked as a system power/VT keysym.`
  }
  if (chord === 'alt+f4' || chord === 'ctrl+q' || chord === 'win+l' || chord === 'ctrl+alt+l') {
    return `Shortcut "${rawSpec}" is blocked on Linux.`
  }
  if (
    modifiers.length === 2 &&
    modifiers[0] === 'alt' &&
    modifiers[1] === 'ctrl' &&
    (key === 'backspace' || /^f(?:[1-9]|1[0-2])$/.test(key))
  ) {
    return `Shortcut "${rawSpec}" is blocked on Linux.`
  }

  return null
}

function assertShortcutAllowed(
  rawSpec: string,
  allowSystemShortcut: boolean | undefined,
  platform: NodeJS.Platform
): void {
  if (allowSystemShortcut === true) return
  const reason = getBlockedSystemShortcutReason(rawSpec, platform)
  if (reason) {
    throw new ComputerControlError(
      'system_shortcut_blocked',
      `Blocked system shortcut "${rawSpec}": ${reason} Pass allowSystemShortcut=true only if explicitly instructed by the user.`,
      { key: rawSpec, reason }
    )
  }
}

const MAX_WINDOW_ID = 0xffffffff

function assertNonNegInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a non-negative integer.`
    )
  }
}

function assertWindowId(value: number, field = 'windowId'): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_WINDOW_ID) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a 32-bit unsigned integer (0..${MAX_WINDOW_ID}).`
    )
  }
}

function assertPositiveInt(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new ComputerControlError(
      'invalid_argument',
      `Argument "${field}" must be a positive integer (>= 1).`
    )
  }
}

function assertFiniteNumber(value: number, field: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ComputerControlError('invalid_argument', `Argument "${field}" must be a finite number.`)
  }
}

function validateObserveParams(params: ComputerObserveParams): void {
  if (typeof params.app !== 'string' || !params.app.trim()) {
    throw new ComputerControlError('invalid_argument', 'Argument "app" must be a non-empty string.')
  }
  if (params.windowId !== undefined && params.windowIndex !== undefined) {
    throw new ComputerControlError(
      'invalid_argument',
      'Arguments "windowId" and "windowIndex" are mutually exclusive.'
    )
  }
  if (params.windowId !== undefined) assertWindowId(params.windowId, 'windowId')
  if (params.windowIndex !== undefined) assertNonNegInt(params.windowIndex, 'windowIndex')
  if (params.session && params.worktree) {
    throw new ComputerControlError(
      'invalid_argument',
      'Arguments "session" and "worktree" are mutually exclusive.'
    )
  }
  if (
    params.screenshotFormat !== undefined &&
    params.screenshotFormat !== 'png' &&
    params.screenshotFormat !== 'jpeg'
  ) {
    throw new ComputerControlError(
      'invalid_argument',
      'Argument "screenshotFormat" must be "png" or "jpeg".'
    )
  }
  if (params.screenshotScale !== undefined) {
    if (
      typeof params.screenshotScale !== 'number' ||
      !Number.isFinite(params.screenshotScale) ||
      params.screenshotScale <= 0
    ) {
      throw new ComputerControlError(
        'invalid_argument',
        'Argument "screenshotScale" must be a finite number > 0.'
      )
    }
  }
  if (params.screenshotMaxEdge !== undefined) {
    assertPositiveInt(params.screenshotMaxEdge, 'screenshotMaxEdge')
  }
}

function buildHelperObserveParams(params: ComputerObserveParams): Record<string, unknown> {
  const out: Record<string, unknown> = { app: params.app.trim() }
  if (params.windowId !== undefined) out.windowId = params.windowId
  if (params.windowIndex !== undefined) out.windowIndex = params.windowIndex
  if (params.restoreWindow !== undefined) out.restoreWindow = params.restoreWindow
  if (params.noScreenshot !== undefined) out.noScreenshot = params.noScreenshot
  if (params.screenshotFormat !== undefined) out.screenshotFormat = params.screenshotFormat
  if (params.screenshotScale !== undefined) out.screenshotScale = params.screenshotScale
  if (params.screenshotMaxEdge !== undefined) out.screenshotMaxEdge = params.screenshotMaxEdge
  return out
}

function normalizeActionVerification(action: ComputerActionInfo): ComputerActionInfo {
  if (action.verification && typeof action.verification === 'object' && 'state' in action.verification) {
    return action
  }
  return {
    ...action,
    verification: {
      state: 'unverified',
      reason:
        action.path === 'synthetic'
          ? 'synthetic_input'
          : action.path === 'clipboard'
            ? 'clipboard_paste'
            : 'accessibility_action_unasserted'
    }
  }
}

function extractCapabilitiesSummary(
  handshake: ComputerHandshakeResult | null
): ComputerCapabilitiesSummary | null {
  if (!handshake?.supports?.input) return null
  return {
    backgroundInput: Boolean(handshake.supports.input.background),
    screenCaptureKit: Boolean(handshake.supports.input.screenCaptureKit),
    remoteAccessibility: Boolean(handshake.supports.input.remoteAccessibility)
  }
}

interface ActiveControlHydration {
  appName?: string | null
  bundleId?: string | null
  windowId?: number | null
  windowTitle?: string | null
  delivery?: 'background' | 'foreground' | null
}

function extractSnapshotHydration(
  snapshot: ComputerSnapshotResponse['snapshot'] | undefined,
  delivery: 'background' | 'foreground' | null = null
): ActiveControlHydration {
  if (!snapshot) return { delivery }
  return {
    appName: snapshot.app?.name ?? null,
    bundleId: snapshot.app?.bundleId ?? null,
    windowId: snapshot.window?.id ?? null,
    windowTitle: snapshot.window?.title ?? null,
    delivery
  }
}

function extractActionHydration(raw: ComputerActionResponse): ActiveControlHydration {
  return extractSnapshotHydration(raw.snapshot, raw.action?.delivery ?? null)
}

export interface ComputerSidecarManagerOptions {
  getEnabled: () => boolean
  getOverlayEnabled?: () => boolean
  activeControlHoldMs?: number
  resourcesPath?: string
  helperPathOverride?: string
  onStateChanged?: (status: ComputerStatusSnapshot) => void
  clientOptions?: Partial<Omit<ComputerHelperClientOptions, 'resolveHelperPath' | 'onStateChange'>>
  waitPollMs?: number
  screenshotDir?: string
  platformOverride?: NodeJS.Platform
  darwinReleaseOverride?: string
  now?: () => number
}

export class ComputerSidecarManager implements ComputerControlTarget {
  private readonly getEnabled: () => boolean
  private readonly getOverlayEnabled: () => boolean
  private readonly activeControlHoldMs: number
  private readonly resourcesPath?: string
  private readonly helperPathOverride?: string
  private readonly onStateChanged?: (status: ComputerStatusSnapshot) => void
  private readonly waitPollMs: number
  private readonly screenshotDir: string
  private readonly isDefaultScreenshotDir: boolean
  private readonly platform: NodeJS.Platform
  private readonly darwinReleaseOverride?: string
  private readonly now: () => number

  private readonly client: ComputerHelperClient
  private readonly diffCache: TreeDiffCache
  private readonly activeWaitControllers = new Set<AbortController>()

  private disposed = false
  private lastPermissions: ComputerPermissionsStatus | null = null
  private lastCapabilities: ComputerCapabilitiesSummary | null = null
  private lastError: string | null = null
  private lastClientError: string | null = null
  private lastCheckedAt: string | null = null
  private lastClientRunning = false
  private activeControl: ComputerActiveControl | null = null
  private activeControlInFlight = 0
  private activeControlClearTimer: NodeJS.Timeout | null = null
  private activeControlEpoch = 0

  constructor(options: ComputerSidecarManagerOptions) {
    this.getEnabled = options.getEnabled
    this.getOverlayEnabled = options.getOverlayEnabled ?? (() => true)
    this.activeControlHoldMs =
      typeof options.activeControlHoldMs === 'number' &&
      Number.isFinite(options.activeControlHoldMs) &&
      options.activeControlHoldMs >= 0
        ? options.activeControlHoldMs
        : DEFAULT_ACTIVE_CONTROL_HOLD_MS
    this.resourcesPath = options.resourcesPath
    this.helperPathOverride = options.helperPathOverride
    this.onStateChanged = options.onStateChanged
    this.waitPollMs = options.waitPollMs ?? DEFAULT_WAIT_POLL_MS
    this.platform = options.platformOverride ?? process.platform
    this.darwinReleaseOverride = options.darwinReleaseOverride
    this.now = options.now ?? (() => Date.now())

    if (options.screenshotDir) {
      this.screenshotDir = options.screenshotDir
      this.isDefaultScreenshotDir = false
    } else {
      this.screenshotDir = path.join(os.tmpdir(), COMPUTER_SCREENSHOT_DIR_NAME)
      this.isDefaultScreenshotDir = true
    }

    this.diffCache = new TreeDiffCache({ now: this.now })
    this.client = new ComputerHelperClient({
      resolveHelperPath: () => this.resolveHelperPath(),
      requireSupportedMacOs:
        options.clientOptions?.requireSupportedMacOs ??
        options.clientOptions?.requireDarwinKernel22 ??
        (options.platformOverride === undefined && options.darwinReleaseOverride === undefined),
      ...options.clientOptions,
      getOverlayEnabled:
        options.clientOptions?.getOverlayEnabled ?? (() => Boolean(this.getOverlayEnabled())),
      onStateChange: (rt) => {
        const wasRunning = this.lastClientRunning
        this.lastClientRunning = rt.running
        if (wasRunning && !rt.running && !rt.starting) {
          this.clearActiveControl(false)
        }
        if (rt.handshake) {
          this.lastCapabilities = extractCapabilitiesSummary(rt.handshake)
        }
        const prevClientError = this.lastClientError
        this.lastClientError = rt.lastError
        if (rt.lastError) {
          this.lastError = rt.lastError
        } else if (rt.running || (prevClientError !== null && this.lastError === prevClientError)) {
          this.lastError = null
        }
        this.emitStatusSnapshot()
      }
    })
  }

  private isSupported(): boolean {
    if (this.platform !== 'darwin') return false
    if (this.darwinReleaseOverride !== undefined) {
      return isSupportedMacOsDarwinRelease(this.darwinReleaseOverride)
    }
    if (process.platform === 'darwin') {
      return isSupportedMacOsDarwinRelease(os.release())
    }
    return true
  }

  private assertOperational(): void {
    if (this.disposed || !this.getEnabled()) {
      throw new ComputerControlError(
        'computer_disabled',
        this.disposed
          ? 'Computer Use manager has been disposed.'
          : 'Computer Use is disabled in TBoat settings.'
      )
    }
  }

  private abortActiveWaits(): void {
    for (const controller of this.activeWaitControllers) {
      controller.abort()
    }
    this.activeWaitControllers.clear()
  }

  resolveHelperPath(): string | null {
    const candidates: string[] = []
    if (this.helperPathOverride?.trim()) {
      candidates.push(this.helperPathOverride.trim())
    }
    const envPath = process.env.TBOAT_COMPUTER_HELPER_PATH?.trim()
    if (envPath) {
      candidates.push(envPath)
    }
    const resources = this.resourcesPath || (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (resources) {
      candidates.push(
        path.join(resources, 'TBoat Computer Use.app', 'Contents', 'MacOS', 'tboat-computer-use-macos')
      )
    }
    candidates.push(
      path.resolve(
        __dirname,
        '../../../build/TBoat Computer Use.app/Contents/MacOS/tboat-computer-use-macos'
      )
    )

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate
      }
    }
    return null
  }

  private buildStatusSnapshot(): ComputerStatusSnapshot {
    const supported = this.isSupported()
    const enabled = Boolean(this.getEnabled())
    const helperPath = this.resolveHelperPath()
    const helperAvailable = Boolean(helperPath && existsSync(helperPath))
    const rt = this.client.getRuntimeState()
    const effectiveError = this.lastError ?? rt.lastError

    let helperState: ComputerHelperState
    if (!supported) {
      helperState = 'unsupported'
    } else if (!helperAvailable) {
      helperState = 'unavailable'
    } else if (!enabled) {
      helperState = 'disabled'
    } else if (rt.starting) {
      helperState = 'starting'
    } else if (rt.running) {
      helperState = 'running'
    } else if (effectiveError) {
      helperState = 'error'
    } else {
      helperState = 'idle'
    }

    return {
      supported,
      enabled,
      helperAvailable,
      helperPath,
      helperState,
      helperPid: rt.pid,
      capabilities: extractCapabilitiesSummary(rt.handshake) ?? this.lastCapabilities,
      permissions: this.lastPermissions ? { ...this.lastPermissions } : null,
      activeControl: this.activeControl ? { ...this.activeControl } : null,
      lastError: effectiveError,
      checkedAt: this.lastCheckedAt
    }
  }

  private clearActiveControlTimer(): void {
    if (this.activeControlClearTimer) {
      clearTimeout(this.activeControlClearTimer)
      this.activeControlClearTimer = null
    }
  }

  private clearActiveControl(emit = false): void {
    this.activeControlEpoch += 1
    this.clearActiveControlTimer()
    const hadActive = this.activeControl !== null
    this.activeControl = null
    if (emit && hadActive) {
      this.emitStatusSnapshot()
    }
  }

  private hydrateActiveControl(epoch: number, patch: ActiveControlHydration): void {
    if (
      this.activeControlEpoch !== epoch ||
      this.disposed ||
      !this.getEnabled() ||
      !this.activeControl
    ) {
      return
    }
    const nextAppName =
      typeof patch.appName === 'string' && patch.appName.trim()
        ? patch.appName.trim()
        : this.activeControl.appName
    const nextBundleId =
      patch.bundleId !== undefined
        ? typeof patch.bundleId === 'string' && patch.bundleId.trim()
          ? patch.bundleId.trim()
          : null
        : this.activeControl.bundleId
    const nextWindowId =
      patch.windowId !== undefined ? patch.windowId : this.activeControl.windowId
    const nextWindowTitle =
      patch.windowTitle !== undefined
        ? typeof patch.windowTitle === 'string' && patch.windowTitle.trim()
          ? patch.windowTitle.trim()
          : null
        : this.activeControl.windowTitle
    const nextDelivery =
      patch.delivery !== undefined ? patch.delivery : this.activeControl.delivery

    this.activeControl = {
      ...this.activeControl,
      appName: nextAppName,
      bundleId: nextBundleId,
      windowId: nextWindowId,
      windowTitle: nextWindowTitle,
      delivery: nextDelivery,
      updatedAt: this.now()
    }
    if (this.activeControlInFlight > 1) {
      this.emitStatusSnapshot()
    }
  }

  private async withActiveControl<T>(
    initial: {
      action: string
      app: string
      windowId?: number
    },
    fn: (hydrate: (patch: ActiveControlHydration) => void) => Promise<T>
  ): Promise<T> {
    if (this.disposed || !this.getEnabled()) {
      return await fn(() => undefined)
    }

    this.clearActiveControlTimer()
    this.activeControlInFlight += 1
    const epoch = this.activeControlEpoch

    const requestedApp = initial.app.trim()
    const requestedAppLower = requestedApp.toLowerCase()
    const prev = this.activeControl
    const sameApp =
      prev !== null &&
      (prev.appName.toLowerCase() === requestedAppLower ||
        (prev.bundleId !== null && prev.bundleId.toLowerCase() === requestedAppLower))
    const sameWindow =
      sameApp &&
      (initial.windowId === undefined ||
        prev.windowId === null ||
        prev.windowId === initial.windowId)

    this.activeControl = {
      active: true,
      appName: sameApp ? prev.appName : requestedApp,
      bundleId: sameApp ? prev.bundleId : null,
      windowId: initial.windowId ?? (sameWindow ? prev.windowId : null),
      windowTitle: sameWindow ? prev.windowTitle : null,
      action: initial.action,
      delivery: null,
      updatedAt: this.now()
    }
    this.emitStatusSnapshot()

    try {
      return await fn((patch) => this.hydrateActiveControl(epoch, patch))
    } finally {
      this.activeControlInFlight = Math.max(0, this.activeControlInFlight - 1)
      if (this.activeControlEpoch === epoch) {
        if (this.disposed || !this.getEnabled() || !this.client.isRunning()) {
          this.clearActiveControl(true)
        } else if (this.activeControlInFlight === 0 && this.activeControl) {
          this.activeControl = {
            ...this.activeControl,
            active: false,
            updatedAt: this.now()
          }
          this.emitStatusSnapshot()
          this.clearActiveControlTimer()
          const clearEpoch = this.activeControlEpoch
          this.activeControlClearTimer = setTimeout(() => {
            this.activeControlClearTimer = null
            if (this.activeControlEpoch !== clearEpoch || this.activeControlInFlight > 0) {
              return
            }
            if (this.activeControl !== null) {
              this.activeControl = null
              this.emitStatusSnapshot()
            }
          }, this.activeControlHoldMs)
          this.activeControlClearTimer.unref?.()
        }
      }
    }
  }

  private emitStatusSnapshot(): void {
    this.onStateChanged?.(this.buildStatusSnapshot())
  }

  async getStatus(options?: ComputerGetStatusOptions): Promise<ComputerStatusSnapshot> {
    const supported = this.isSupported()
    const helperPath = this.resolveHelperPath()
    const helperAvailable = Boolean(helperPath && existsSync(helperPath))

    if (
      supported &&
      helperAvailable &&
      helperPath &&
      (options?.refresh || options?.prompt || !this.lastPermissions)
    ) {
      const prevPerms = this.lastPermissions
      const probeTimeoutMs = options?.timeoutMs
      try {
        let perms: ComputerPermissionsStatus
        if (options?.prompt && options?.skipGranted) {
          const initial = await probeHelperPermissions(helperPath, {
            timeoutMs: probeTimeoutMs
          })
          const alreadyGranted =
            options.prompt === 'accessibility'
              ? initial.accessibility
              : options.prompt === 'screen_recording'
                ? initial.screenRecording
                : false
          perms = alreadyGranted
            ? initial
            : await probeHelperPermissions(helperPath, {
                prompt: options.prompt,
                timeoutMs: probeTimeoutMs
              })
        } else {
          perms = await probeHelperPermissions(helperPath, {
            prompt: options?.prompt,
            timeoutMs: probeTimeoutMs
          })
        }
        this.lastPermissions = perms
        this.lastError = perms.error ?? null
        this.lastCheckedAt = new Date(this.now()).toISOString()

        // If macOS TCC permissions changed (granted or revoked) while a helper was running,
        // shut down the helper so the next RPC spawns fresh with updated TCC state.
        if (
          prevPerms &&
          (prevPerms.accessibility !== perms.accessibility ||
            prevPerms.screenRecording !== perms.screenRecording)
        ) {
          await this.client.shutdown()
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.lastError = message
        this.lastCheckedAt = new Date(this.now()).toISOString()
        this.lastPermissions = {
          accessibility: false,
          screenRecording: false,
          helperBundleId: DEFAULT_HELPER_BUNDLE_ID,
          error: message
        }
      }
    }

    const snapshot = this.buildStatusSnapshot()
    this.onStateChanged?.(snapshot)
    return snapshot
  }

  async testConnection(): Promise<ComputerTestConnectionResult> {
    this.assertOperational()

    const start = this.now()
    const supported = this.isSupported()
    const helperPath = this.resolveHelperPath()
    if (!supported) {
      return {
        ok: false,
        latencyMs: this.now() - start,
        appCount: 0,
        permissions: this.lastPermissions,
        capabilities: this.lastCapabilities,
        error: `Computer Use is only supported on macOS ${COMPUTER_USE_MIN_MACOS_VERSION} or later.`
      }
    }
    if (!helperPath || !existsSync(helperPath)) {
      return {
        ok: false,
        latencyMs: this.now() - start,
        appCount: 0,
        permissions: this.lastPermissions,
        capabilities: this.lastCapabilities,
        error: 'TBoat Computer Use helper app was not found.'
      }
    }

    try {
      const handshake = await this.client.ensureHandshake()
      if (this.disposed || !this.getEnabled()) {
        await this.client.shutdown()
        this.assertOperational()
      }
      this.lastCapabilities = extractCapabilitiesSummary(handshake)
      const listRes = await this.client.call<ComputerListAppsResult>('listApps', {})
      if (this.disposed || !this.getEnabled()) {
        await this.client.shutdown()
        this.assertOperational()
      }
      const perms = await probeHelperPermissions(helperPath).catch(() => this.lastPermissions)
      if (perms) {
        this.lastPermissions = perms
      }
      this.lastError = null
      this.lastCheckedAt = new Date(this.now()).toISOString()
      this.emitStatusSnapshot()
      return {
        ok: true,
        latencyMs: Math.max(0, this.now() - start),
        appCount: Array.isArray(listRes?.apps) ? listRes.apps.length : 0,
        permissions: this.lastPermissions,
        capabilities: this.lastCapabilities
      }
    } catch (err) {
      if (err instanceof ComputerControlError && err.code === 'computer_disabled') {
        throw err
      }
      const message = err instanceof Error ? err.message : String(err)
      this.lastError = message
      this.lastCheckedAt = new Date(this.now()).toISOString()
      this.emitStatusSnapshot()
      return {
        ok: false,
        latencyMs: Math.max(0, this.now() - start),
        appCount: 0,
        permissions: this.lastPermissions,
        capabilities: this.lastCapabilities,
        error: message
      }
    }
  }

  async notifyEnabledChanged(): Promise<void> {
    if (!this.getEnabled()) {
      this.clearActiveControl(false)
      this.abortActiveWaits()
      this.lastError = null
      this.client.clearError()
      await this.client.shutdown()
      this.diffCache.clear()
    }
    this.emitStatusSnapshot()
  }

  async notifyOverlaySettingChanged(): Promise<void> {
    if (this.disposed || !this.client.isRunning()) {
      return
    }
    const enabled = Boolean(this.getOverlayEnabled())
    try {
      await this.client.callIfRunning<{ enabled: boolean }>('setOverlayEnabled', { enabled })
    } catch {
      // Best-effort sync; helper may be shutting down or restarting with updated env.
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearActiveControl(false)
    this.abortActiveWaits()
    this.lastError = null
    await this.client.dispose()
    this.diffCache.clear()
  }

  // ─── Screenshot Offload & Cleanup (#28 §1.5, #30 §2.7) ────────────────────

  private ensureScreenshotDir(): string {
    if (!existsSync(this.screenshotDir)) {
      mkdirSync(this.screenshotDir, { recursive: true, mode: 0o700 })
    }
    const stat = lstatSync(this.screenshotDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ComputerControlError(
        'screenshot_failed',
        `Screenshot directory "${this.screenshotDir}" is not a regular directory.`
      )
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new ComputerControlError(
        'screenshot_failed',
        `Screenshot directory "${this.screenshotDir}" is not owned by the current user.`
      )
    }
    try {
      chmodSync(this.screenshotDir, 0o700)
    } catch {
      // Best-effort permission tightening.
    }
    if (this.isDefaultScreenshotDir) {
      const expected = path.join(realpathSync(os.tmpdir()), COMPUTER_SCREENSHOT_DIR_NAME)
      if (realpathSync(this.screenshotDir) !== expected) {
        throw new ComputerControlError(
          'screenshot_failed',
          `Screenshot directory path check failed for "${this.screenshotDir}".`
        )
      }
    }
    this.maybeCleanupOldScreenshots()
    return this.screenshotDir
  }

  private maybeCleanupOldScreenshots(): void {
    try {
      const markerPath = path.join(this.screenshotDir, '.last-cleanup')
      const currentNow = this.now()
      if (existsSync(markerPath)) {
        const markerStat = statSync(markerPath)
        if (currentNow - markerStat.mtimeMs < SCREENSHOT_CLEANUP_INTERVAL_MS) {
          return
        }
      }

      const entries = readdirSync(this.screenshotDir)
      for (const entry of entries) {
        if (!/^shot-\d+-[0-9a-f]{8}\.(png|jpg)$/.test(entry)) continue
        const full = path.join(this.screenshotDir, entry)
        try {
          const st = lstatSync(full)
          if (st.isFile() && currentNow - st.mtimeMs > SCREENSHOT_TTL_MS) {
            unlinkSync(full)
          }
        } catch {
          // Ignore individual unlink failures.
        }
      }

      writeFileSync(markerPath, String(currentNow), { encoding: 'utf8', mode: 0o600 })
      chmodSync(markerPath, 0o600)
    } catch {
      // Best-effort cleanup only.
    }
  }

  private offloadScreenshotPayload(
    shot: ComputerScreenshotPayload
  ): { offloaded: ComputerScreenshotPayload; inline: InlineScreenshotImage | null } {
    const rawBase64 =
      typeof shot.data === 'string' && shot.data.length > 0
        ? shot.data
        : typeof shot.base64 === 'string' && shot.base64.length > 0
          ? shot.base64
          : null

    const format: 'png' | 'jpeg' = shot.format === 'jpeg' ? 'jpeg' : 'png'
    const mimeType: 'image/png' | 'image/jpeg' = format === 'jpeg' ? 'image/jpeg' : 'image/png'

    if (!rawBase64) {
      return {
        offloaded: {
          ...shot,
          format,
          mimeType
        },
        inline: null
      }
    }

    const dir = this.ensureScreenshotDir()
    const ext = format === 'jpeg' ? 'jpg' : 'png'
    const filename = `shot-${this.now()}-${randomBytes(4).toString('hex')}.${ext}`
    const filePath = path.join(dir, filename)
    const buffer = Buffer.from(rawBase64, 'base64')
    writeFileSync(filePath, buffer, { mode: 0o600 })
    chmodSync(filePath, 0o600)

    const expiresAt = new Date(this.now() + SCREENSHOT_TTL_MS).toISOString()
    const offloaded: ComputerScreenshotPayload = {
      path: filePath,
      mimeType,
      dataOmitted: true,
      expiresAt,
      format,
      width: shot.width,
      height: shot.height,
      scale: shot.scale
    }

    return {
      offloaded,
      inline: { data: rawBase64, mimeType }
    }
  }

  private postProcessSnapshotResponse<T extends ComputerSnapshotResponse>(
    raw: T,
    options: {
      enableDiff: boolean
      session?: string
      worktree?: string
      callerId?: string
      query?: string
      maxElements?: number
    }
  ): T {
    const sessionNamespace =
      options.session || (!options.worktree ? options.callerId : undefined)

    let processedSnapshot = this.diffCache.applyAndRecord(raw.snapshot, {
      enableDiff: options.enableDiff,
      session: sessionNamespace,
      worktree: options.worktree
    })

    if (options.query || options.maxElements !== undefined) {
      processedSnapshot = {
        ...processedSnapshot,
        treeText: filterTreeByQuery(processedSnapshot.treeText, {
          query: options.query,
          maxElements: options.maxElements
        })
      }
    }

    let screenshot = raw.screenshot
    let inline: InlineScreenshotImage | null = null
    if (screenshot) {
      const res = this.offloadScreenshotPayload(screenshot)
      screenshot = res.offloaded
      inline = res.inline
    }

    const result: T = {
      ...raw,
      snapshot: processedSnapshot,
      screenshot
    }
    if (inline) {
      attachInlineScreenshotImage(result, inline)
    }
    return result
  }

  private postProcessActionResponse(
    raw: ComputerActionResponse,
    params: ComputerObserveParams,
    callerId?: string
  ): ComputerActionResponse {
    const normalized: ComputerActionResponse = {
      ...raw,
      action: normalizeActionVerification(raw.action)
    }
    return this.postProcessSnapshotResponse(normalized, {
      enableDiff: params.treeDiff !== false,
      session: params.session,
      worktree: params.worktree,
      callerId
    })
  }

  // ─── 17 ComputerControlTarget Methods ─────────────────────────────────────

  async capabilities(): Promise<ComputerHandshakeResult> {
    const handshake = await this.client.ensureHandshake()
    return {
      ...handshake,
      supports: {
        ...handshake.supports,
        observation: {
          ...handshake.supports.observation,
          // Sidecar implements Orca's treeDiff engine on top of helper snapshots.
          treeDiff: true
        }
      }
    }
  }

  async permissions(args?: ComputerPermissionsArgs): Promise<ComputerPermissionsResult> {
    const helperPath = this.resolveHelperPath()
    if (!this.isSupported() || !helperPath) {
      return {
        platform: this.platform,
        helperAppPath: helperPath,
        helperBundleId: DEFAULT_HELPER_BUNDLE_ID,
        accessibility: false,
        screenRecording: false,
        screenLocked: false,
        permissions: [
          { id: 'accessibility', status: 'unsupported' },
          { id: 'screenshots', status: 'unsupported' }
        ],
        openedSettings: false,
        nextStep: `Computer Use requires macOS ${COMPUTER_USE_MIN_MACOS_VERSION}+ with the TBoat Computer Use helper installed.`
      }
    }

    const prevPerms = this.lastPermissions
    const wantPromptAccessibility =
      args?.prompt === true && (!args.id || args.id === 'accessibility')
    const wantPromptScreenshots =
      args?.prompt === true && (!args.id || args.id === 'screenshots')

    let status: ComputerPermissionsStatus
    try {
      if (args?.skipGranted === true && (wantPromptAccessibility || wantPromptScreenshots)) {
        const initial = await probeHelperPermissions(helperPath)
        const promptAccessibility = wantPromptAccessibility && !initial.accessibility
        const promptScreenshots = wantPromptScreenshots && !initial.screenRecording
        status =
          promptAccessibility || promptScreenshots
            ? await probeHelperPermissions(helperPath, {
                promptAccessibility,
                promptScreenshots
              })
            : initial
      } else {
        status = await probeHelperPermissions(helperPath, {
          promptAccessibility: wantPromptAccessibility,
          promptScreenshots: wantPromptScreenshots
        })
      }
    } catch {
      const rpcRaw = await this.client.call<unknown>('permissions', {
        ...(args?.id ? { id: args.id } : {}),
        ...(args?.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(wantPromptAccessibility ? { promptAccessibility: true } : {}),
        ...(wantPromptScreenshots ? { promptScreenshots: true } : {}),
        ...(args?.skipGranted !== undefined ? { skipGranted: args.skipGranted } : {})
      })
      status = parsePermissionStatusJson(rpcRaw)
    }

    this.lastPermissions = status
    this.lastCheckedAt = new Date(this.now()).toISOString()
    if (
      prevPerms &&
      (prevPerms.accessibility !== status.accessibility ||
        prevPerms.screenRecording !== status.screenRecording)
    ) {
      await this.client.shutdown()
    }
    this.emitStatusSnapshot()

    const missing: string[] = []
    if (!status.accessibility) missing.push('Accessibility')
    if (!status.screenRecording) missing.push('Screen Recording')

    return {
      platform: this.platform,
      helperAppPath: helperPath,
      helperBundleId: status.helperBundleId ?? DEFAULT_HELPER_BUNDLE_ID,
      accessibility: status.accessibility,
      screenRecording: status.screenRecording,
      screenLocked: Boolean(status.screenLocked),
      permissions: [
        { id: 'accessibility', status: status.accessibility ? 'granted' : 'not-granted' },
        { id: 'screenshots', status: status.screenRecording ? 'granted' : 'not-granted' }
      ],
      openedSettings: false,
      nextStep:
        missing.length > 0
          ? `Grant ${missing.join(' and ')} to "TBoat Computer Use" in macOS System Settings -> Privacy & Security.`
          : null
    }
  }

  async listApps(): Promise<ComputerListAppsResult> {
    return await this.client.call<ComputerListAppsResult>('listApps', {})
  }

  async launchApp(args: ComputerLaunchAppArgs): Promise<ComputerLaunchAppResult> {
    if (typeof args.app !== 'string' || !args.app.trim()) {
      throw new ComputerControlError('invalid_argument', 'Argument "app" must be a non-empty string.')
    }
    const appName = args.app.trim()
    return await this.withActiveControl({ action: 'launchApp', app: appName }, async (hydrate) => {
      const result = await this.client.call<ComputerLaunchAppResult>('launchApp', {
        app: appName,
        ...(args.activate !== undefined ? { activate: args.activate } : {})
      })
      hydrate({
        appName: result.app?.name ?? appName,
        bundleId: result.app?.bundleId ?? null,
        delivery: result.delivery ?? (args.activate ? 'foreground' : 'background')
      })
      return result
    })
  }

  async listWindows(args: ComputerListWindowsArgs): Promise<ComputerListWindowsResult> {
    if (typeof args.app !== 'string' || !args.app.trim()) {
      throw new ComputerControlError('invalid_argument', 'Argument "app" must be a non-empty string.')
    }
    return await this.client.call<ComputerListWindowsResult>('listWindows', {
      app: args.app.trim()
    })
  }

  async getAppState(
    args: ComputerGetAppStateArgs,
    callerId?: string
  ): Promise<ComputerSnapshotResponse> {
    validateObserveParams(args)
    if (args.rootElementIndex !== undefined) {
      assertPositiveInt(args.rootElementIndex, 'rootElementIndex')
    }
    if (args.maxElements !== undefined) {
      assertPositiveInt(args.maxElements, 'maxElements')
    }

    const rpcParams = buildHelperObserveParams(args)
    if (args.rootElementIndex !== undefined) {
      rpcParams.rootElementIndex = args.rootElementIndex
    }

    return await this.withActiveControl(
      { action: 'getAppState', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerSnapshotResponse>('getAppState', rpcParams)
        hydrate(
          extractSnapshotHydration(raw.snapshot, args.restoreWindow ? 'foreground' : 'background')
        )
        return this.postProcessSnapshotResponse(raw, {
          enableDiff: args.treeDiff === true,
          session: args.session,
          worktree: args.worktree,
          callerId,
          query: args.query,
          maxElements: args.maxElements
        })
      }
    )
  }

  async screenshot(
    args: ComputerScreenshotArgs,
    callerId?: string
  ): Promise<ComputerScreenshotToolResult> {
    const format = args.screenshotFormat ?? args.format ?? 'png'
    const observeParams: ComputerObserveParams = {
      app: args.app,
      windowId: args.windowId,
      windowIndex: args.windowIndex,
      restoreWindow: args.restoreWindow,
      noScreenshot: false,
      screenshotFormat: format,
      screenshotScale: args.screenshotScale,
      screenshotMaxEdge: args.screenshotMaxEdge
    }
    validateObserveParams(observeParams)

    return await this.withActiveControl(
      { action: 'screenshot', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerSnapshotResponse>(
          'getAppState',
          buildHelperObserveParams(observeParams)
        )
        const delivery = args.restoreWindow ? 'foreground' : 'background'
        hydrate(extractSnapshotHydration(raw.snapshot, delivery))

        // Record snapshot baseline in diff cache for subsequent actions on the same window.
        this.diffCache.applyAndRecord(raw.snapshot, {
          enableDiff: false,
          session: callerId
        })

        if (!raw.screenshot) {
          const errMsg =
            raw.screenshotStatus.state === 'failed'
              ? raw.screenshotStatus.message
              : 'Helper did not return a screenshot payload.'
          throw new ComputerControlError('screenshot_failed', errMsg)
        }

        const { offloaded, inline } = this.offloadScreenshotPayload(raw.screenshot)
        if (!offloaded.path) {
          throw new ComputerControlError(
            'screenshot_failed',
            'Helper screenshot payload contained no image data.'
          )
        }

        const engine =
          raw.screenshotStatus.state === 'captured' ? raw.screenshotStatus.metadata.engine : 'unknown'
        const mimeType =
          offloaded.mimeType ?? (offloaded.format === 'jpeg' ? 'image/jpeg' : 'image/png')

        const result: ComputerScreenshotToolResult = {
          path: offloaded.path,
          ...(inline ? { base64: inline.data } : {}),
          mimeType,
          format: offloaded.format,
          width: offloaded.width,
          height: offloaded.height,
          scale: offloaded.scale,
          appName: raw.snapshot.app.name,
          bundleId: raw.snapshot.app.bundleId,
          pid: raw.snapshot.app.pid,
          windowId: raw.snapshot.window.id,
          windowIndex: raw.snapshot.window.index,
          windowTitle: raw.snapshot.window.title,
          delivery,
          engine,
          expiresAt: offloaded.expiresAt ?? new Date(this.now() + SCREENSHOT_TTL_MS).toISOString()
        }
        if (inline) {
          attachInlineScreenshotImage(result, inline)
        }
        return result
      }
    )
  }

  async wait(args: ComputerWaitArgs, callerId?: string): Promise<ComputerWaitResult> {
    if (typeof args.app !== 'string' || !args.app.trim()) {
      throw new ComputerControlError('invalid_argument', 'Argument "app" must be a non-empty string.')
    }
    if (args.windowId !== undefined && args.windowIndex !== undefined) {
      throw new ComputerControlError(
        'invalid_argument',
        'Arguments "windowId" and "windowIndex" are mutually exclusive.'
      )
    }
    if (args.windowId !== undefined) assertWindowId(args.windowId, 'windowId')
    if (args.windowIndex !== undefined) assertNonNegInt(args.windowIndex, 'windowIndex')
    if (args.session && args.worktree) {
      throw new ComputerControlError(
        'invalid_argument',
        'Arguments "session" and "worktree" are mutually exclusive.'
      )
    }

    const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : undefined
    const enabled =
      typeof args.enabled === 'string' && args.enabled.trim() ? args.enabled.trim() : undefined
    const windowTitle =
      typeof args.windowTitle === 'string' && args.windowTitle.trim()
        ? args.windowTitle.trim()
        : undefined

    const conditionCount = [text, enabled, windowTitle].filter(Boolean).length
    if (conditionCount !== 1) {
      throw new ComputerControlError(
        'invalid_argument',
        'Exactly one of "text", "enabled", or "windowTitle" must be provided to wait.'
      )
    }

    if (windowTitle && (args.windowId !== undefined || args.windowIndex !== undefined)) {
      throw new ComputerControlError(
        'invalid_argument',
        'Argument "windowTitle" cannot be combined with "windowId" or "windowIndex".'
      )
    }

    if (args.maxElements !== undefined) {
      assertPositiveInt(args.maxElements, 'maxElements')
    }

    const timeoutMs = args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_WAIT_TIMEOUT_MS
    ) {
      throw new ComputerControlError(
        'invalid_argument',
        `Argument "timeoutMs" must be between 1 and ${MAX_WAIT_TIMEOUT_MS}.`
      )
    }

    this.assertOperational()

    const waitController = new AbortController()
    this.activeWaitControllers.add(waitController)

    try {
      if (enabled) {
        const caps = await this.capabilities()
        this.assertOperational()
        if (!caps.supports?.observation?.disabledState) {
          throw new ComputerControlError(
            'unsupported_capability',
            'The Computer Use helper does not report disabledState for --enabled waits.'
          )
        }
      }

      const startedAt = this.now()
      const deadline = startedAt + timeoutMs
      let sawEmptyWindowTitlesOnly = false
      let lastTransientError: string | null = null

      while (true) {
        this.assertOperational()
        const remainingMs = Math.max(0, deadline - this.now())
        const readTimeoutMs = Math.max(remainingMs, 2_000)

        try {
          if (windowTitle) {
            const listRes = await this.client.call<ComputerListWindowsResult>(
              'listWindows',
              { app: args.app.trim() },
              { timeoutMs: readTimeoutMs }
            )
            this.assertOperational()
            const needle = windowTitle.toLowerCase()
            const matched = listRes.windows.find((w) => w.title.toLowerCase().includes(needle))
            if (matched) {
              return {
                ...listRes,
                matchedWindow: matched,
                wait: {
                  kind: 'windowTitle',
                  value: windowTitle,
                  elapsedMs: Math.max(0, this.now() - startedAt)
                }
              }
            }
            if (listRes.windows.length > 0 && listRes.windows.every((w) => w.title === '')) {
              sawEmptyWindowTitlesOnly = true
            }
          } else {
            const rpcParams: Record<string, unknown> = {
              app: args.app.trim(),
              noScreenshot: true
            }
            if (args.windowId !== undefined) rpcParams.windowId = args.windowId
            if (args.windowIndex !== undefined) rpcParams.windowIndex = args.windowIndex

            const snapRes = await this.client.call<ComputerSnapshotResponse>(
              'getAppState',
              rpcParams,
              { timeoutMs: readTimeoutMs }
            )
            this.assertOperational()

            const query = (text ?? enabled)!
            const { matches } = findMatchingElements(snapRes.snapshot.treeText, query)

            if (text && matches.length >= 1) {
              const processed = this.postProcessSnapshotResponse(snapRes, {
                enableDiff: false,
                session: args.session,
                worktree: args.worktree,
                callerId,
                query: text,
                maxElements: args.maxElements
              })
              return {
                ...processed,
                wait: {
                  kind: 'text',
                  value: text,
                  elapsedMs: Math.max(0, this.now() - startedAt)
                }
              }
            }

            if (enabled && matches.length >= 1) {
              const disabledSet = snapRes.snapshot.disabledElementIndexes
                ? new Set(snapRes.snapshot.disabledElementIndexes)
                : undefined
              const allEnabled = matches.every((el) => !isParsedElementDisabled(el, disabledSet))
              if (allEnabled) {
                const processed = this.postProcessSnapshotResponse(snapRes, {
                  enableDiff: false,
                  session: args.session,
                  worktree: args.worktree,
                  callerId,
                  query: enabled,
                  maxElements: args.maxElements
                })
                return {
                  ...processed,
                  wait: {
                    kind: 'enabled',
                    value: enabled,
                    elapsedMs: Math.max(0, this.now() - startedAt)
                  }
                }
              }
            }
          }
        } catch (err) {
          this.assertOperational()
          if (
            err instanceof ComputerControlError &&
            TRANSIENT_WAIT_ERROR_CODES.has(err.code) &&
            this.now() < deadline
          ) {
            lastTransientError = `${err.code}: ${err.message}`
          } else {
            throw err
          }
        }

        this.assertOperational()
        const leftMs = deadline - this.now()
        if (leftMs <= 0) {
          const conditionDesc = text
            ? `text "${text}"`
            : enabled
              ? `enabled element "${enabled}"`
              : `window title "${windowTitle}"`
          const permissionHint =
            windowTitle && sawEmptyWindowTitlesOnly
              ? ' All discovered windows had empty titles; ensure Screen Recording permission is granted to "TBoat Computer Use".'
              : ''
          const transientNote = lastTransientError ? ` Last error: ${lastTransientError}` : ''
          throw new ComputerControlError(
            'wait_timeout',
            `Timed out after ${timeoutMs}ms waiting for ${conditionDesc} in "${args.app}".${permissionHint}${transientNote}`,
            {
              app: args.app,
              timeoutMs,
              elapsedMs: Math.max(0, this.now() - startedAt),
              kind: text ? 'text' : enabled ? 'enabled' : 'windowTitle',
              value: (text ?? enabled ?? windowTitle)!
            }
          )
        }

        await sleepAbortable(Math.min(this.waitPollMs, leftMs), waitController.signal)
        this.assertOperational()
      }
    } finally {
      this.activeWaitControllers.delete(waitController)
    }
  }

  async click(args: ComputerClickArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    const hasElement = args.elementIndex !== undefined
    const hasCoords = args.x !== undefined || args.y !== undefined
    if (hasElement === hasCoords) {
      throw new ComputerControlError(
        'invalid_argument',
        'Provide either "elementIndex" or both "x" and "y" coordinates for click.'
      )
    }

    const rpcParams = buildHelperObserveParams(args)
    if (hasElement) {
      assertPositiveInt(args.elementIndex!, 'elementIndex')
      rpcParams.elementIndex = args.elementIndex
    } else {
      if (args.x === undefined || args.y === undefined) {
        throw new ComputerControlError(
          'invalid_argument',
          'Both "x" and "y" are required for coordinate click.'
        )
      }
      assertFiniteNumber(args.x, 'x')
      assertFiniteNumber(args.y, 'y')
      rpcParams.x = args.x
      rpcParams.y = args.y
    }

    if (args.clickCount !== undefined) {
      if (!Number.isInteger(args.clickCount) || args.clickCount < 1 || args.clickCount > 3) {
        throw new ComputerControlError(
          'invalid_argument',
          'Argument "clickCount" must be an integer between 1 and 3.'
        )
      }
      rpcParams.clickCount = args.clickCount
    }
    if (args.mouseButton !== undefined) {
      if (args.mouseButton !== 'left' && args.mouseButton !== 'right' && args.mouseButton !== 'middle') {
        throw new ComputerControlError(
          'invalid_argument',
          'Argument "mouseButton" must be "left", "right", or "middle".'
        )
      }
      rpcParams.mouseButton = args.mouseButton
    }
    if (args.modifiers !== undefined && args.modifiers.trim()) {
      rpcParams.modifiers = args.modifiers.trim()
    }

    return await this.withActiveControl(
      { action: 'click', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('click', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async performSecondaryAction(
    args: ComputerSecondaryActionArgs,
    callerId?: string
  ): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    assertPositiveInt(args.elementIndex, 'elementIndex')
    if (typeof args.action !== 'string' || !args.action.trim()) {
      throw new ComputerControlError(
        'invalid_argument',
        'Argument "action" must be a non-empty string.'
      )
    }

    const rpcParams = {
      ...buildHelperObserveParams(args),
      elementIndex: args.elementIndex,
      action: args.action.trim()
    }
    return await this.withActiveControl(
      { action: 'performSecondaryAction', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>(
          'performSecondaryAction',
          rpcParams
        )
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async scroll(args: ComputerScrollArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    if (
      args.direction !== 'up' &&
      args.direction !== 'down' &&
      args.direction !== 'left' &&
      args.direction !== 'right'
    ) {
      throw new ComputerControlError(
        'invalid_argument',
        'Argument "direction" must be "up", "down", "left", or "right".'
      )
    }
    const hasElement = args.elementIndex !== undefined
    const hasCoords = args.x !== undefined || args.y !== undefined
    if (hasElement && hasCoords) {
      throw new ComputerControlError(
        'invalid_argument',
        'Specify either "elementIndex" or "(x, y)" for scroll, not both.'
      )
    }

    const rpcParams: Record<string, unknown> = {
      ...buildHelperObserveParams(args),
      direction: args.direction
    }
    if (hasElement) {
      assertPositiveInt(args.elementIndex!, 'elementIndex')
      rpcParams.elementIndex = args.elementIndex
    } else if (hasCoords) {
      if (args.x === undefined || args.y === undefined) {
        throw new ComputerControlError(
          'invalid_argument',
          'Both "x" and "y" are required when scrolling by coordinates.'
        )
      }
      assertFiniteNumber(args.x, 'x')
      assertFiniteNumber(args.y, 'y')
      rpcParams.x = args.x
      rpcParams.y = args.y
    }
    if (args.pages !== undefined) {
      if (typeof args.pages !== 'number' || !Number.isFinite(args.pages) || args.pages <= 0) {
        throw new ComputerControlError(
          'invalid_argument',
          'Argument "pages" must be a finite number > 0.'
        )
      }
      rpcParams.pages = args.pages
    }

    return await this.withActiveControl(
      { action: 'scroll', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('scroll', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async drag(args: ComputerDragArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    const hasElements =
      args.fromElementIndex !== undefined || args.toElementIndex !== undefined
    const hasCoords =
      args.fromX !== undefined ||
      args.fromY !== undefined ||
      args.toX !== undefined ||
      args.toY !== undefined
    if (hasElements === hasCoords) {
      throw new ComputerControlError(
        'invalid_argument',
        'Provide either (fromElementIndex, toElementIndex) or (fromX, fromY, toX, toY) for drag.'
      )
    }

    const rpcParams = buildHelperObserveParams(args)
    if (hasElements) {
      if (args.fromElementIndex === undefined || args.toElementIndex === undefined) {
        throw new ComputerControlError(
          'invalid_argument',
          'Both "fromElementIndex" and "toElementIndex" are required for element drag.'
        )
      }
      assertPositiveInt(args.fromElementIndex, 'fromElementIndex')
      assertPositiveInt(args.toElementIndex, 'toElementIndex')
      rpcParams.fromElementIndex = args.fromElementIndex
      rpcParams.toElementIndex = args.toElementIndex
    } else {
      if (
        args.fromX === undefined ||
        args.fromY === undefined ||
        args.toX === undefined ||
        args.toY === undefined
      ) {
        throw new ComputerControlError(
          'invalid_argument',
          'All of "fromX", "fromY", "toX", and "toY" are required for coordinate drag.'
        )
      }
      assertFiniteNumber(args.fromX, 'fromX')
      assertFiniteNumber(args.fromY, 'fromY')
      assertFiniteNumber(args.toX, 'toX')
      assertFiniteNumber(args.toY, 'toY')
      rpcParams.fromX = args.fromX
      rpcParams.fromY = args.fromY
      rpcParams.toX = args.toX
      rpcParams.toY = args.toY
    }

    return await this.withActiveControl(
      { action: 'drag', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('drag', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async typeText(args: ComputerTypeTextArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    if (typeof args.text !== 'string') {
      throw new ComputerControlError('invalid_argument', 'Argument "text" must be a string.')
    }
    const rpcParams: Record<string, unknown> = {
      ...buildHelperObserveParams(args),
      text: args.text
    }
    if (args.elementIndex !== undefined) {
      assertPositiveInt(args.elementIndex, 'elementIndex')
      rpcParams.elementIndex = args.elementIndex
    }

    return await this.withActiveControl(
      { action: 'typeText', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('typeText', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async pressKey(args: ComputerPressKeyArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    if (typeof args.key !== 'string' || !args.key.trim()) {
      throw new ComputerControlError('invalid_argument', 'Argument "key" must be a non-empty string.')
    }
    const parsed = parseKeyChord(args.key, this.platform)
    assertShortcutAllowed(args.key, args.allowSystemShortcut, this.platform)
    if (parsed.modifiers.length > 0) {
      throw new ComputerControlError(
        'invalid_argument',
        'pressKey accepts a single key without modifiers; use hotkey for modifier chords.'
      )
    }

    const rpcParams: Record<string, unknown> = {
      ...buildHelperObserveParams(args),
      key: args.key.trim(),
      ...(args.allowSystemShortcut ? { allowSystemShortcut: true } : {})
    }
    return await this.withActiveControl(
      { action: 'pressKey', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('pressKey', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async hotkey(args: ComputerHotkeyArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    if (typeof args.key !== 'string' || !args.key.trim()) {
      throw new ComputerControlError('invalid_argument', 'Argument "key" must be a non-empty string.')
    }
    const parsed = parseKeyChord(args.key, this.platform)
    if (parsed.modifiers.length === 0) {
      throw new ComputerControlError(
        'invalid_argument',
        'hotkey requires at least one modifier plus a key (e.g. "Cmd+C"); use pressKey for a single key.'
      )
    }
    assertShortcutAllowed(args.key, args.allowSystemShortcut, this.platform)

    const rpcParams: Record<string, unknown> = {
      ...buildHelperObserveParams(args),
      key: args.key.trim(),
      ...(args.allowSystemShortcut ? { allowSystemShortcut: true } : {})
    }
    return await this.withActiveControl(
      { action: 'hotkey', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('hotkey', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async pasteText(args: ComputerPasteTextArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    if (typeof args.text !== 'string') {
      throw new ComputerControlError('invalid_argument', 'Argument "text" must be a string.')
    }
    if (Buffer.byteLength(args.text, 'utf8') > MAX_PASTE_TEXT_BYTES) {
      throw new ComputerControlError(
        'invalid_argument',
        `Argument "text" exceeds maximum clipboard payload size of ${MAX_PASTE_TEXT_BYTES} bytes.`
      )
    }

    const rpcParams = {
      ...buildHelperObserveParams(args),
      text: args.text
    }
    return await this.withActiveControl(
      { action: 'pasteText', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('pasteText', rpcParams)
        hydrate(extractActionHydration(raw))
        return this.postProcessActionResponse(raw, args, callerId)
      }
    )
  }

  async setValue(args: ComputerSetValueArgs, callerId?: string): Promise<ComputerActionResponse> {
    validateObserveParams(args)
    assertPositiveInt(args.elementIndex, 'elementIndex')
    if (typeof args.value !== 'string') {
      throw new ComputerControlError('invalid_argument', 'Argument "value" must be a string.')
    }

    const rpcParams = {
      ...buildHelperObserveParams(args),
      elementIndex: args.elementIndex,
      value: args.value
    }
    return await this.withActiveControl(
      { action: 'setValue', app: args.app, windowId: args.windowId },
      async (hydrate) => {
        const raw = await this.client.call<ComputerActionResponse>('setValue', rpcParams)
        hydrate(extractActionHydration(raw))
        const processed = this.postProcessActionResponse(raw, args, callerId)

        // Convert setValue readback `value_mismatch` -> thrown `verification_failed` (#30 §2.2),
        // while mapping redacted or truncated prefix-matching previews to `readback_unsupported`.
        const verification = processed.action.verification
        if (verification.state === 'unverified' && verification.reason === 'value_mismatch') {
          const preview = verification.actualPreview
          const isRedacted = preview === '[redacted]'
          const isTruncatedPrefixMatch =
            typeof preview === 'string' &&
            preview.length >= 500 &&
            preview.endsWith('...') &&
            args.value.startsWith(preview.slice(0, -3))

          if (isRedacted || isTruncatedPrefixMatch) {
            return {
              ...processed,
              action: {
                ...processed.action,
                verification: {
                  state: 'unverified',
                  reason: 'readback_unsupported',
                  actualPreview: preview
                }
              }
            }
          }

          throw new ComputerControlError(
            'verification_failed',
            `set-value did not take effect: after the write the element reads ${JSON.stringify(preview ?? '')}, not the requested value.`,
            {
              elementIndex: args.elementIndex,
              requestedValue: args.value,
              actualPreview: preview ?? null
            }
          )
        }

        return processed
      }
    )
  }
}
