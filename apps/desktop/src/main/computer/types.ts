import {
  COMPUTER_ERROR_HTTP_STATUS,
  KNOWN_COMPUTER_ERROR_CODES,
  getComputerErrorHttpStatus,
  type ComputerControlErrorCode,
  type ComputerMcpConfig
} from '../../shared/computer-tools.js'

export type {
  ComputerActiveControl,
  ComputerCapabilitiesSummary,
  ComputerGetStatusOptions,
  ComputerHelperState,
  ComputerPermissionPane,
  ComputerPermissionsStatus,
  ComputerStatusSnapshot,
  ComputerTestConnectionResult
} from '../../shared/types.js'

export {
  COMPUTER_ERROR_HTTP_STATUS,
  KNOWN_COMPUTER_ERROR_CODES,
  getComputerErrorHttpStatus,
  type ComputerControlErrorCode,
  type ComputerMcpConfig
}

export class ComputerControlError extends Error {
  readonly code: ComputerControlErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: ComputerControlErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ComputerControlError'
    this.code = code
    this.details = details
  }
}

export interface ComputerSupports {
  apps: {
    list: boolean
    bundleIds: boolean
    pids: boolean
    launch: boolean
  }
  windows: {
    list: boolean
    targetById: boolean
    targetByIndex: boolean
    focus: boolean
    moveResize: boolean
  }
  observation: {
    screenshot: boolean
    annotatedScreenshot: boolean
    elementFrames: boolean
    ocr: boolean
    disabledState: boolean
    treeDiff: boolean
  }
  actions: {
    click: boolean
    typeText: boolean
    typeTextElement: boolean
    pressKey: boolean
    hotkey: boolean
    pasteText: boolean
    scroll: boolean
    drag: boolean
    setValue: boolean
    performAction: boolean
  }
  surfaces: {
    menus: boolean
    dialogs: boolean
    dock: boolean
    menubar: boolean
  }
  input: {
    background: boolean
    screenCaptureKit?: boolean
    remoteAccessibility?: boolean
  }
}

export interface ComputerHandshakeResult {
  platform: string
  provider: string
  providerVersion: string
  protocolVersion: number
  supports: ComputerSupports
}

export interface ComputerAppInfo {
  name: string
  bundleId: string | null
  pid: number
  isRunning?: boolean
  accessory?: boolean
  lastUsedAt?: string | null
  useCount?: number | null
}

export interface ComputerWindowInfo {
  index: number
  app?: ComputerAppInfo
  id: number | null
  title: string
  x: number | null
  y: number | null
  width: number
  height: number
  isMinimized: boolean | null
  isOffscreen: boolean | null
  screenIndex: number | null
  platform?: string
}

export interface ComputerObserveParams {
  app: string
  windowId?: number
  windowIndex?: number
  session?: string
  worktree?: string
  restoreWindow?: boolean
  treeDiff?: boolean
  noScreenshot?: boolean
  screenshotFormat?: 'png' | 'jpeg'
  screenshotScale?: number
  screenshotMaxEdge?: number
}

export interface ComputerSnapshotTreeDiffMeta {
  baseSnapshotId: string
  changed: number
  added: 0
  removed: number
}

export interface ComputerSnapshotWindow {
  title: string
  id: number | null
  index: number | null
  x: number | null
  y: number | null
  width: number
  height: number
  isMinimized: boolean | null
  isOffscreen: boolean | null
  screenIndex: number | null
}

export interface ComputerSnapshotData {
  id: string
  app: {
    name: string
    bundleId: string | null
    pid: number
  }
  window: ComputerSnapshotWindow
  coordinateSpace: 'window'
  treeText: string
  elementCount: number
  focusedElementId: number | null
  disabledElementIndexes?: number[]
  rootElementIndex?: number
  truncation: {
    truncated: boolean
    maxNodes: number
    maxDepth: number
    maxDepthReached: boolean
  }
  treeDiff?: ComputerSnapshotTreeDiffMeta
}

export interface ComputerScreenshotPayload {
  data?: string
  base64?: string
  path?: string
  mimeType?: 'image/png' | 'image/jpeg'
  dataOmitted?: true
  expiresAt?: string
  format: 'png' | 'jpeg'
  width: number
  height: number
  scale: number
}

export type ComputerScreenshotStatus =
  | {
      state: 'captured'
      metadata: {
        engine: 'cgWindowList' | 'screenCaptureKit' | 'unknown'
        windowId: number | null
      }
    }
  | { state: 'skipped'; reason: 'no_screenshot_flag' | string }
  | { state: 'failed'; code: 'screenshot_failed' | string; message: string }

export interface ComputerSnapshotResponse {
  snapshot: ComputerSnapshotData
  screenshot: ComputerScreenshotPayload | null
  screenshotStatus: ComputerScreenshotStatus
}

export type ComputerUnverifiedReason =
  | 'accessibility_action_unasserted'
  | 'suspected_noop'
  | 'synthetic_input'
  | 'clipboard_paste'
  | 'text_mismatch'
  | 'value_mismatch'
  | 'readback_unsupported'
  | 'scroll_direction_mismatch'
  | 'window_changed'
  | 'provider_unavailable'

export type ComputerActionVerification =
  | {
      state: 'verified'
      property: 'value' | 'focusedText' | 'selection' | 'scrollPosition' | string
    }
  | {
      state: 'unverified'
      reason: ComputerUnverifiedReason
      actualPreview?: string | null
    }

export interface ComputerActionInfo {
  delivery: 'background' | 'foreground'
  path: 'accessibility' | 'clipboard' | 'synthetic'
  actionName: string | null
  fallbackReason: string | null
  targetWindowId: number | null
  targetWindowIndex: number | null
  scrollPosition?: {
    axis: 'vertical' | 'horizontal'
    before: number
    after: number
  }
  verification: ComputerActionVerification
}

export interface ComputerActionResponse extends ComputerSnapshotResponse {
  action: ComputerActionInfo
}

export interface ComputerPermissionsArgs {
  id?: 'accessibility' | 'screenshots'
  prompt?: boolean
  skipGranted?: boolean
}

export interface ComputerPermissionEntry {
  id: 'accessibility' | 'screenshots'
  status: 'granted' | 'not-granted' | 'unsupported'
}

export interface ComputerPermissionsResult {
  platform: string
  helperAppPath: string | null
  helperBundleId: string
  accessibility: boolean
  screenRecording: boolean
  screenLocked: boolean
  permissions: ComputerPermissionEntry[]
  openedSettings: boolean
  nextStep: string | null
}

export interface ComputerListAppsResult {
  apps: ComputerAppInfo[]
}

export interface ComputerLaunchAppArgs {
  app: string
  activate?: boolean
}

export interface ComputerLaunchAppResult {
  app: ComputerAppInfo
  launched: boolean
  delivery: 'background' | 'foreground'
}

export interface ComputerListWindowsArgs {
  app: string
}

export interface ComputerListWindowsResult {
  app: ComputerAppInfo
  windows: ComputerWindowInfo[]
}

export interface ComputerGetAppStateArgs extends ComputerObserveParams {
  rootElementIndex?: number
  query?: string
  maxElements?: number
}

export interface ComputerScreenshotArgs {
  app: string
  windowId?: number
  windowIndex?: number
  restoreWindow?: boolean
  format?: 'png' | 'jpeg'
  screenshotFormat?: 'png' | 'jpeg'
  screenshotScale?: number
  screenshotMaxEdge?: number
}

export interface ComputerScreenshotToolResult {
  path: string
  base64?: string
  mimeType: 'image/png' | 'image/jpeg'
  format: 'png' | 'jpeg'
  width: number
  height: number
  scale: number
  appName: string
  bundleId: string | null
  pid: number
  windowId: number | null
  windowIndex: number | null
  windowTitle: string
  delivery: 'background' | 'foreground'
  engine: 'cgWindowList' | 'screenCaptureKit' | 'unknown'
  expiresAt: string
}

export interface ComputerWaitArgs {
  app: string
  windowId?: number
  windowIndex?: number
  session?: string
  worktree?: string
  text?: string
  enabled?: string
  windowTitle?: string
  timeoutMs?: number
  maxElements?: number
}

export interface ComputerWaitMeta {
  kind: 'text' | 'enabled' | 'windowTitle'
  value: string
  elapsedMs: number
}

export type ComputerWaitResult =
  | (ComputerSnapshotResponse & { wait: ComputerWaitMeta })
  | (ComputerListWindowsResult & {
      matchedWindow: ComputerWindowInfo
      wait: ComputerWaitMeta
    })

export interface ComputerClickArgs extends ComputerObserveParams {
  elementIndex?: number
  x?: number
  y?: number
  clickCount?: number
  mouseButton?: 'left' | 'right' | 'middle'
  modifiers?: string
}

export interface ComputerSecondaryActionArgs extends ComputerObserveParams {
  elementIndex: number
  action: string
}

export interface ComputerScrollArgs extends ComputerObserveParams {
  elementIndex?: number
  x?: number
  y?: number
  direction: 'up' | 'down' | 'left' | 'right'
  pages?: number
}

export interface ComputerDragArgs extends ComputerObserveParams {
  fromElementIndex?: number
  toElementIndex?: number
  fromX?: number
  fromY?: number
  toX?: number
  toY?: number
}

export interface ComputerTypeTextArgs extends ComputerObserveParams {
  text: string
  elementIndex?: number
}

export interface ComputerPressKeyArgs extends ComputerObserveParams {
  key: string
  allowSystemShortcut?: boolean
}

export interface ComputerHotkeyArgs extends ComputerObserveParams {
  key: string
  allowSystemShortcut?: boolean
}

export interface ComputerPasteTextArgs extends ComputerObserveParams {
  text: string
}

export interface ComputerSetValueArgs extends ComputerObserveParams {
  elementIndex: number
  value: string
}

export interface ComputerControlTarget {
  capabilities(callerId?: string): Promise<ComputerHandshakeResult>
  permissions(args?: ComputerPermissionsArgs, callerId?: string): Promise<ComputerPermissionsResult>
  listApps(callerId?: string): Promise<ComputerListAppsResult>
  launchApp(args: ComputerLaunchAppArgs, callerId?: string): Promise<ComputerLaunchAppResult>
  listWindows(args: ComputerListWindowsArgs, callerId?: string): Promise<ComputerListWindowsResult>
  getAppState(args: ComputerGetAppStateArgs, callerId?: string): Promise<ComputerSnapshotResponse>
  screenshot(args: ComputerScreenshotArgs, callerId?: string): Promise<ComputerScreenshotToolResult>
  wait(args: ComputerWaitArgs, callerId?: string): Promise<ComputerWaitResult>
  click(args: ComputerClickArgs, callerId?: string): Promise<ComputerActionResponse>
  performSecondaryAction(args: ComputerSecondaryActionArgs, callerId?: string): Promise<ComputerActionResponse>
  scroll(args: ComputerScrollArgs, callerId?: string): Promise<ComputerActionResponse>
  drag(args: ComputerDragArgs, callerId?: string): Promise<ComputerActionResponse>
  typeText(args: ComputerTypeTextArgs, callerId?: string): Promise<ComputerActionResponse>
  pressKey(args: ComputerPressKeyArgs, callerId?: string): Promise<ComputerActionResponse>
  hotkey(args: ComputerHotkeyArgs, callerId?: string): Promise<ComputerActionResponse>
  pasteText(args: ComputerPasteTextArgs, callerId?: string): Promise<ComputerActionResponse>
  setValue(args: ComputerSetValueArgs, callerId?: string): Promise<ComputerActionResponse>
}

export interface ComputerControlConnectionInfo {
  baseUrl: string
  mcpUrl: string
  token: string
}
