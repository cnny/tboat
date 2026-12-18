import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import electronRuntime from 'electron'
import type {
  BrowserWindow,
  Event as ElectronEvent,
  Input,
  KeyboardInputEvent,
  MouseInputEvent,
  OnBeforeRequestListenerDetails,
  OnCompletedListenerDetails,
  OnErrorOccurredListenerDetails,
  Session,
  WebContents,
  WebContentsConsoleMessageEventParams,
  WebContentsView
} from 'electron'
import type {
  BrowserAiActivity,
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserConsoleLogsOptions,
  BrowserCreateTabInput,
  BrowserFindInPageOptions,
  BrowserFindState,
  BrowserGrabbedElement,
  BrowserHistorySuggestion,
  BrowserNetworkEntry,
  BrowserNetworkLogsOptions,
  BrowserReloadOptions,
  BrowserShortcutAction,
  BrowserStateSnapshot,
  BrowserStopFindInPageOptions,
  BrowserTabInfo,
  BrowserViewportPreset
} from '../../shared/types.js'
import {
  BrowserControlError,
  type AiClickArgs,
  type AiClickResult,
  type AiConsoleArgs,
  type AiConsoleResult,
  type AiEvalArgs,
  type AiEvalResult,
  type AiFillArgs,
  type AiFillResult,
  type AiGetTextArgs,
  type AiGetTextResult,
  type AiHistoryNavArgs,
  type AiHistoryNavResult,
  type AiHoverArgs,
  type AiHoverResult,
  type AiListTabsResult,
  type AiNavigateArgs,
  type AiNavigateResult,
  type AiNetworkArgs,
  type AiNetworkResult,
  type AiOpenUrlArgs,
  type AiOpenUrlResult,
  type AiPressArgs,
  type AiPressResult,
  type AiReloadArgs,
  type AiReloadResult,
  type AiScreenshotArgs,
  type AiScreenshotResult,
  type AiScrollArgs,
  type AiScrollResult,
  type AiSelectArgs,
  type AiSelectResult,
  type AiSnapshotArgs,
  type AiSnapshotResult,
  type AiTypeArgs,
  type AiTypeResult,
  type AiWaitArgs,
  type AiWaitResult,
  type BrowserControlErrorCode,
  type BrowserControlTarget,
  type BrowserEffects
} from './control-server.js'
import {
  buildAiCursorScript,
  buildDomQuietWaitScript,
  buildDomSnapshotScript,
  buildFillElementScript,
  buildGetTextScript,
  buildResolveTargetScript,
  buildSafeEvalScript,
  buildScrollScript,
  buildSelectOptionScript,
  buildStartGrabModeScript,
  buildStopGrabModeScript,
  buildWaitCheckScript,
  computeSnapshotDelta,
  type PageEvalScriptError,
  type PageEvalScriptResult,
  type PageFillResult,
  type PageGrabResult,
  type PageResolveResult,
  type PageScrollResult,
  type PageSelectResult,
  type PageSnapshotScriptResult,
  type PageTextResult,
  type PageWaitCheckResult
} from './page-scripts.js'

export { BrowserControlError, type BrowserControlErrorCode, type BrowserEffects }

export const BROWSER_SESSION_PARTITION = 'persist:tboat-browser'
export const DEFAULT_HIDDEN_VIEW_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 } as const

export function scaleCssCoordsToDip(
  x: number,
  y: number,
  zoomFactor: number
): { x: number; y: number } {
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  return {
    x: Math.round(x * safeZoom),
    y: Math.round(y * safeZoom)
  }
}

const RING_BUFFER_CAP = 500
const HISTORY_CAP = 500
const HISTORY_SAVE_DEBOUNCE_MS = 500
const AI_TAB_AFFINITY_MS = 20_000
const AI_ACTIVITY_CLEAR_DELAY_MS = 1_200
const NAV_SETTLE_TIMEOUT_MS = 5_000
const PENDING_REQUEST_CAP = 2_000

const VIEWPORT_METRICS: Record<
  Exclude<BrowserViewportPreset, 'responsive'>,
  { width: number; height: number; deviceScaleFactor: number; mobile: boolean }
> = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  tablet: { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }
}

export interface NormalizeBrowserUrlOptions {
  allowSearch?: boolean
}

const LOCAL_HOST_RE =
  /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i
const PRIVATE_IPV4_RE =
  /^(10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?::\d{1,5})?(?:[/?#].*)?$/
const DOTLESS_HOST_PORT_RE =
  /^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?):(\d{1,5})(?:[/?#].*)?$/
const KNOWN_NON_HOST_SCHEMES = new Set([
  'http',
  'https',
  'about',
  'javascript',
  'vbscript',
  'file',
  'data',
  'chrome',
  'chrome-extension',
  'devtools',
  'edge',
  'blob',
  'filesystem',
  'ftp',
  'ftps',
  'mailto',
  'tel',
  'sms',
  'ws',
  'wss',
  'view-source',
  'tboat'
])
const BARE_DOMAIN_RE =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+([a-zA-Z]{2,63})(?::(\d{1,5}))?(?:([/?#].*))?$/
const NON_DOMAIN_BARE_SUFFIXES = new Set([
  'json', 'json5', 'jsonc', 'jsonl',
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'xhtml',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'lock',
  'txt', 'log', 'csv', 'tsv', 'sql', 'sqlite', 'db',
  'md', 'mdx', 'rst', 'tex',
  'vue', 'svelte', 'astro', 'php', 'rb', 'java', 'kt', 'kts', 'swift',
  'cpp', 'hpp', 'cxx', 'cs', 'dart', 'lua', 'zig', 'go', 'py',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif',
  'mp3', 'mp4', 'wav', 'ogg', 'webm', 'mov', 'avi', 'mkv',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'rar', '7z',
  'wasm', 'map', 'bak', 'tmp', 'swp', 'pem', 'crt', 'cer', 'key', 'p12', 'pfx', 'jks',
  'dmg', 'pkg', 'deb', 'rpm', 'exe', 'msi', 'dll', 'dylib', 'apk', 'ipa', 'hap',
  'prisma', 'graphql', 'gql', 'proto', 'tf', 'tfvars', 'hcl',
  'keys', 'values', 'entries', 'length', 'prototype', 'constructor',
  'parse', 'stringify', 'assign', 'filter', 'reduce', 'slice', 'split', 'join',
  'replace', 'match', 'exec', 'error', 'warn', 'debug', 'trace', 'assert',
  'cwd', 'exit', 'argv', 'stdout', 'stderr', 'stdin', 'then', 'catch', 'finally',
  'resolve', 'reject'
])
const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/

/**
 * Pure URL normalizer for both address-bar input and AI navigation.
 * - Accepts `about:blank`, `http://`, `https://`
 * - Prefixes `http://` for `localhost:*`, `127.0.0.1:*`, `[::1]:*`, private LAN IPs,
 *   dotless intranet `host:port` (e.g. `dev-api:8080`), and `.local` hosts
 * - Prefixes `https://` for bare domains (e.g. `example.com/docs`), while keeping
 *   version strings, camelCase identifiers, and filenames (e.g. `v2.1.0`, `React.useEffect`,
 *   `package.json`) on search fallback
 * - Rejects unsafe schemes (`javascript:`, `file:`, `data:`, `vbscript:`, `chrome:`, etc.)
 * - Falls back to Google search for free-text queries (unless `allowSearch: false`)
 */
export function normalizeBrowserUrl(
  raw: string,
  options?: NormalizeBrowserUrlOptions
): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    return 'about:blank'
  }
  if (/^about:blank$/i.test(trimmed)) {
    return 'about:blank'
  }

  // Explicit http(s):// URL
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new BrowserControlError('browser_unsafe_url', `Invalid URL: "${trimmed}"`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserControlError(
        'browser_unsafe_url',
        `Unsupported URL protocol: ${parsed.protocol}`
      )
    }
    return parsed.toString()
  }

  // Localhost / loopback / private LAN IPv4 with optional port and path (must check BEFORE generic scheme regex)
  if (LOCAL_HOST_RE.test(trimmed) || PRIVATE_IPV4_RE.test(trimmed)) {
    try {
      return new URL(`http://${trimmed}`).toString()
    } catch {
      throw new BrowserControlError('browser_unsafe_url', `Invalid local URL: "${trimmed}"`)
    }
  }

  // Dotless intranet hostname:port (e.g. dev-api:8080, staging:3000/api) before generic scheme regex
  const dotlessHostPortMatch = !/\s/.test(trimmed) ? DOTLESS_HOST_PORT_RE.exec(trimmed) : null
  if (dotlessHostPortMatch) {
    const host = dotlessHostPortMatch[1]!.toLowerCase()
    const portNum = Number(dotlessHostPortMatch[2])
    if (
      /[a-z]/.test(host) &&
      !KNOWN_NON_HOST_SCHEMES.has(host) &&
      portNum >= 1 &&
      portNum <= 65535
    ) {
      try {
        return new URL(`http://${trimmed}`).toString()
      } catch {
        throw new BrowserControlError('browser_unsafe_url', `Invalid intranet URL: "${trimmed}"`)
      }
    }
  }

  // Bare domain (including domain:port like example.com:8443 or mybox.local:3000)
  const bareDomainMatch = !/\s/.test(trimmed) ? BARE_DOMAIN_RE.exec(trimmed) : null
  if (bareDomainMatch) {
    const rawTld = bareDomainMatch[1]!
    const tldLower = rawTld.toLowerCase()
    const portStr = bareDomainMatch[2]
    const pathRest = bareDomainMatch[3]
    const hasExplicitPortOrPath = Boolean(portStr || pathRest)
    const looksLikeCodeOrFilename =
      !hasExplicitPortOrPath &&
      (/[a-z][A-Z]/.test(rawTld) || NON_DOMAIN_BARE_SUFFIXES.has(tldLower))
    if (!looksLikeCodeOrFilename) {
      const hostPart = trimmed.split(/[/?#:]/, 1)[0].toLowerCase()
      const scheme = hostPart.endsWith('.local') ? 'http' : 'https'
      try {
        return new URL(`${scheme}://${trimmed}`).toString()
      } catch {
        throw new BrowserControlError('browser_unsafe_url', `Invalid domain URL: "${trimmed}"`)
      }
    }
  }

  // Detect any explicit scheme (javascript:, file:, data:, chrome:, ftp:, etc.)
  const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    // Reject unsafe or non-http(s) schemes
    throw new BrowserControlError(
      'browser_unsafe_url',
      `Blocked unsafe or unsupported URL scheme "${scheme}:". Only http:, https:, and about:blank are allowed.`
    )
  }

  if (options?.allowSearch === false) {
    throw new BrowserControlError(
      'browser_unsafe_url',
      `Invalid navigation URL "${trimmed}". Provide an http(s) URL, localhost address, or domain.`
    )
  }

  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`
}

function getElectronRuntime(): typeof electronRuntime {
  const runtime = electronRuntime as unknown as Partial<typeof electronRuntime> | string
  if (typeof runtime === 'string' || !runtime || !runtime.WebContentsView || !runtime.session) {
    throw new Error('EmbeddedBrowserManager requires the Electron main process runtime.')
  }
  return runtime as typeof electronRuntime
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function mapElectronConsoleLevel(
  level: string | number | undefined
): BrowserConsoleEntry['level'] {
  if (typeof level === 'string') {
    const lower = level.toLowerCase()
    if (lower === 'error') return 'error'
    if (lower === 'warning' || lower === 'warn') return 'warn'
    if (lower === 'info') return 'info'
    if (lower === 'debug' || lower === 'verbose') return 'debug'
    return 'log'
  }
  switch (level) {
    case 0:
      return 'debug'
    case 1:
      return 'info'
    case 2:
      return 'warn'
    case 3:
      return 'error'
    default:
      return 'log'
  }
}

function normalizeElectronKeyCode(key: string): { keyCode: string; printableChar: string | null } {
  const trimmed = key.trim()
  const lower = trimmed.toLowerCase()
  const keyMap: Record<string, string> = {
    enter: 'Return',
    return: 'Return',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    backspace: 'Backspace',
    delete: 'Delete',
    del: 'Delete',
    space: 'Space',
    ' ': 'Space',
    arrowup: 'Up',
    up: 'Up',
    arrowdown: 'Down',
    down: 'Down',
    arrowleft: 'Left',
    left: 'Left',
    arrowright: 'Right',
    right: 'Right',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown'
  }
  if (keyMap[lower]) {
    return {
      keyCode: keyMap[lower],
      printableChar: lower === 'space' || trimmed === ' ' ? ' ' : null
    }
  }
  if (trimmed.length === 1) {
    return { keyCode: trimmed, printableChar: trimmed }
  }
  return { keyCode: trimmed, printableChar: null }
}

function mapModifiers(
  modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>
): KeyboardInputEvent['modifiers'] {
  if (!modifiers || modifiers.length === 0) return undefined
  const out: NonNullable<KeyboardInputEvent['modifiers']> = []
  for (const mod of modifiers) {
    if (mod === 'shift') out.push('shift')
    else if (mod === 'control') out.push('control')
    else if (mod === 'alt') out.push('alt')
    else if (mod === 'meta') out.push('meta')
  }
  return out.length > 0 ? out : undefined
}

export interface EmbeddedBrowserManagerOptions {
  getMainWindow: () => BrowserWindow | null
  userDataPath: string
  controlServerUrl?: () => string | null
  onStateChanged?: (snapshot: BrowserStateSnapshot) => void
  onFindResult?: (result: BrowserFindState) => void
  onElementGrabbed?: (element: BrowserGrabbedElement) => void
  onShortcut?: (action: BrowserShortcutAction) => void
}

interface ManagedTab {
  id: string
  view: WebContentsView
  webContentsId: number
  info: BrowserTabInfo
  navGeneration: number
  consoleLogs: BrowserConsoleEntry[]
  networkLogs: BrowserNetworkEntry[]
  lastFindQuery: string
  lastSnapshotKey: string | null
  lastSnapshotLines: string[] | null
  snapshotRevision: number
  debuggerAttached: boolean
}

interface CallerAffinity {
  tabId: string
  expiresAt: number
}

interface ActionBaseline {
  tabIds: Set<string>
  navGen: number
  consoleErrorTotal: number
}

export class EmbeddedBrowserManager implements BrowserControlTarget {
  private readonly options: EmbeddedBrowserManagerOptions
  private readonly historyPath: string
  private readonly tabs = new Map<string, ManagedTab>()
  private readonly webContentsIdToTabId = new Map<number, string>()
  private readonly pendingRequests = new Map<number, { tabId: string; entry: BrowserNetworkEntry }>()
  private readonly callerAffinities = new Map<string, CallerAffinity>()

  private browserSession: Session | null = null
  private webRequestHooked = false
  private activeTabId: string | null = null
  private currentBounds: BrowserBounds = null
  private visible = false
  private grabModeActive = false
  private grabTabId: string | null = null
  private aiActivity: BrowserAiActivity | null = null
  private aiInFlightCount = 0
  private aiActivityClearTimer: ReturnType<typeof setTimeout> | null = null

  private history = new Map<string, BrowserHistorySuggestion>()
  private historySaveTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: EmbeddedBrowserManagerOptions) {
    this.options = options
    this.historyPath = path.join(options.userDataPath, 'browser-history.json')
    this.loadHistorySync()
  }

  // ─── State & Snapshot ───────────────────────────────────────────────────

  getState(): BrowserStateSnapshot {
    return {
      tabs: Array.from(this.tabs.values()).map((tab) => ({ ...tab.info })),
      activeTabId: this.activeTabId,
      visible: this.visible,
      grabModeActive: this.grabModeActive,
      aiActivity: this.aiActivity ? { ...this.aiActivity } : null,
      controlServerUrl: this.options.controlServerUrl?.() ?? null
    }
  }

  private emitStateChanged(): void {
    if (this.disposed) return
    this.options.onStateChanged?.(this.getState())
  }

  // ─── Electron Session & WebRequest Capture ──────────────────────────────

  private ensureBrowserSession(): Session {
    if (this.browserSession) return this.browserSession
    const { session } = getElectronRuntime()
    const ses = session.fromPartition(BROWSER_SESSION_PARTITION)
    this.browserSession = ses

    if (!this.webRequestHooked) {
      this.webRequestHooked = true
      ses.webRequest.onBeforeRequest((details: OnBeforeRequestListenerDetails, callback) => {
        try {
          if (typeof details.webContentsId === 'number') {
            const tabId = this.webContentsIdToTabId.get(details.webContentsId)
            const tab = tabId ? this.tabs.get(tabId) : undefined
            if (tab) {
              const entry: BrowserNetworkEntry = {
                id: `${details.id}-${Date.now()}`,
                tabId: tab.id,
                method: details.method || 'GET',
                url: details.url,
                resourceType: details.resourceType,
                startedAt: Date.now()
              }
              this.pushRingBuffer(tab.networkLogs, entry)
              if (this.pendingRequests.size >= PENDING_REQUEST_CAP) {
                const oldestKey = this.pendingRequests.keys().next().value
                if (oldestKey !== undefined) {
                  this.pendingRequests.delete(oldestKey)
                }
              }
              this.pendingRequests.set(details.id, { tabId: tab.id, entry })
            }
          }
        } catch {
          // Never block network requests if logging throws
        }
        callback({})
      })

      ses.webRequest.onCompleted((details: OnCompletedListenerDetails) => {
        const pending = this.pendingRequests.get(details.id)
        if (!pending) return
        this.pendingRequests.delete(details.id)
        pending.entry.status = details.statusCode
        pending.entry.statusText = details.statusLine
        pending.entry.ok = details.statusCode >= 200 && details.statusCode < 400
        pending.entry.durationMs = Math.max(0, Date.now() - pending.entry.startedAt)
      })

      ses.webRequest.onErrorOccurred((details: OnErrorOccurredListenerDetails) => {
        const pending = this.pendingRequests.get(details.id)
        if (!pending) return
        this.pendingRequests.delete(details.id)
        pending.entry.ok = false
        pending.entry.error = details.error || 'Network error'
        pending.entry.durationMs = Math.max(0, Date.now() - pending.entry.startedAt)
      })
    }

    return ses
  }

  private pushRingBuffer<T>(arr: T[], item: T): void {
    arr.push(item)
    if (arr.length > RING_BUFFER_CAP) {
      arr.splice(0, arr.length - RING_BUFFER_CAP)
    }
  }

  // ─── Persisted History ──────────────────────────────────────────────────

  private loadHistorySync(): void {
    try {
      const raw = readFileSync(this.historyPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return
      for (const item of parsed) {
        if (
          item &&
          typeof item.url === 'string' &&
          /^https?:\/\//i.test(item.url)
        ) {
          this.history.set(item.url, {
            url: item.url,
            title: typeof item.title === 'string' ? item.title : item.url,
            lastVisitedAt: typeof item.lastVisitedAt === 'number' ? item.lastVisitedAt : Date.now(),
            visitCount: typeof item.visitCount === 'number' && item.visitCount > 0 ? item.visitCount : 1
          })
        }
      }
      this.trimHistory()
    } catch {
      // Fresh install or missing history file
    }
  }

  private recordHistoryVisit(url: string, title?: string): void {
    if (!url || !/^https?:\/\//i.test(url)) return
    const now = Date.now()
    const existing = this.history.get(url)
    if (existing) {
      existing.lastVisitedAt = now
      existing.visitCount += 1
      if (title && title.trim()) {
        existing.title = title.trim()
      }
    } else {
      this.history.set(url, {
        url,
        title: title?.trim() || url,
        lastVisitedAt: now,
        visitCount: 1
      })
    }
    this.trimHistory()
    this.scheduleHistorySave()
  }

  private updateHistoryTitle(url: string, title: string): void {
    if (!url || !title.trim()) return
    const existing = this.history.get(url)
    if (existing && existing.title !== title.trim()) {
      existing.title = title.trim()
      this.scheduleHistorySave()
    }
  }

  private trimHistory(): void {
    if (this.history.size <= HISTORY_CAP) return
    const sorted = Array.from(this.history.values()).sort(
      (a, b) => b.lastVisitedAt - a.lastVisitedAt
    )
    this.history.clear()
    for (const item of sorted.slice(0, HISTORY_CAP)) {
      this.history.set(item.url, item)
    }
  }

  private scheduleHistorySave(): void {
    if (this.disposed) return
    if (this.historySaveTimer) {
      clearTimeout(this.historySaveTimer)
    }
    this.historySaveTimer = setTimeout(() => {
      this.historySaveTimer = null
      void this.flushHistory()
    }, HISTORY_SAVE_DEBOUNCE_MS)
    this.historySaveTimer.unref?.()
  }

  private async flushHistory(): Promise<void> {
    try {
      await mkdir(path.dirname(this.historyPath), { recursive: true })
      const entries = Array.from(this.history.values()).sort(
        (a, b) => b.lastVisitedAt - a.lastVisitedAt
      )
      const tmpPath = `${this.historyPath}.tmp-${process.pid}-${Date.now()}`
      await writeFile(tmpPath, JSON.stringify(entries, null, 2), 'utf8')
      await rename(tmpPath, this.historyPath)
    } catch {
      // Best-effort persistence
    }
  }

  getHistorySuggestions(query?: string, limit = 8): BrowserHistorySuggestion[] {
    const maxItems = Math.max(1, Math.min(50, Math.floor(limit || 8)))
    const q = (query ?? '').trim().toLowerCase()
    const items = Array.from(this.history.values())

    if (!q) {
      return items
        .sort((a, b) => b.lastVisitedAt - a.lastVisitedAt || b.visitCount - a.visitCount)
        .slice(0, maxItems)
        .map((item) => ({ ...item }))
    }

    const scored: Array<{ item: BrowserHistorySuggestion; score: number }> = []
    for (const item of items) {
      const urlLower = item.url.toLowerCase()
      const titleLower = item.title.toLowerCase()
      const strippedUrl = urlLower.replace(/^https?:\/\/(www\.)?/, '')
      let score = 0
      if (strippedUrl.startsWith(q) || urlLower.startsWith(q)) {
        score = 300
      } else if (titleLower.startsWith(q)) {
        score = 220
      } else if (urlLower.includes(q)) {
        score = 150
      } else if (titleLower.includes(q)) {
        score = 100
      }
      if (score > 0) {
        score += Math.min(50, item.visitCount * 3)
        scored.push({ item, score })
      }
    }

    return scored
      .sort((a, b) => b.score - a.score || b.item.lastVisitedAt - a.item.lastVisitedAt)
      .slice(0, maxItems)
      .map((entry) => ({ ...entry.item }))
  }

  // ─── Bounds & Native View Attachment ────────────────────────────────────

  setBounds(bounds: BrowserBounds): { ok: boolean } {
    this.currentBounds = bounds
    return { ok: this.syncViewAttachment() }
  }

  private detachViewFromWindow(view: WebContentsView): void {
    try {
      view.setVisible(false)
    } catch {
      // ignore
    }
    const win = this.options.getMainWindow()
    if (!win || win.isDestroyed()) return
    try {
      if (win.contentView.children.includes(view)) {
        win.contentView.removeChildView(view)
      }
    } catch {
      // ignore
    }
  }

  private syncViewAttachment(): boolean {
    const win = this.options.getMainWindow()
    const bounds = this.currentBounds
    const activeTab = this.activeTabId ? this.tabs.get(this.activeTabId) ?? null : null
    const shouldShow = Boolean(
      !this.disposed &&
        win &&
        !win.isDestroyed() &&
        activeTab &&
        bounds &&
        bounds.width > 0 &&
        bounds.height > 0
    )

    if (!shouldShow || !win || !activeTab || !bounds) {
      for (const tab of this.tabs.values()) {
        this.detachViewFromWindow(tab.view)
      }
      if (this.visible) {
        this.visible = false
        this.emitStateChanged()
      }
      return true
    }

    // Hide & detach any non-active tab views first
    for (const tab of this.tabs.values()) {
      if (tab.id !== activeTab.id) {
        this.detachViewFromWindow(tab.view)
      }
    }

    const zoom = win.webContents.getZoomFactor() || 1
    const rect = {
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.max(1, Math.round(bounds.width * zoom)),
      height: Math.max(1, Math.round(bounds.height * zoom))
    }

    try {
      if (!win.contentView.children.includes(activeTab.view)) {
        win.contentView.addChildView(activeTab.view)
      }
      activeTab.view.setBounds(rect)
      activeTab.view.setVisible(true)
    } catch {
      return false
    }

    if (!this.visible) {
      this.visible = true
      this.emitStateChanged()
    }
    return true
  }

  // ─── Multi-Tab Lifecycle (UI / IPC API) ─────────────────────────────────

  private createManagedTab(initialUrl: string, activate: boolean): ManagedTab {
    const { WebContentsView: ElectronWebContentsView } = getElectronRuntime()
    const ses = this.ensureBrowserSession()

    const view = new ElectronWebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true
      }
    })
    view.setVisible(false)
    view.setBounds({ ...DEFAULT_HIDDEN_VIEW_BOUNDS })

    const now = Date.now()
    const id = `tab-${randomUUID().slice(0, 8)}`
    const wc = view.webContents
    const tab: ManagedTab = {
      id,
      view,
      webContentsId: wc.id,
      info: {
        id,
        url: initialUrl,
        title: initialUrl === 'about:blank' ? 'New Tab' : initialUrl,
        favicon: null,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        viewportPreset: 'responsive',
        devToolsOpen: false,
        lastError: null,
        aiControlledAt: null,
        consoleErrorCount: 0,
        createdAt: now,
        updatedAt: now
      },
      navGeneration: 1,
      consoleLogs: [],
      networkLogs: [],
      lastFindQuery: '',
      lastSnapshotKey: null,
      lastSnapshotLines: null,
      snapshotRevision: 0,
      debuggerAttached: false
    }

    this.tabs.set(id, tab)
    this.webContentsIdToTabId.set(wc.id, id)
    this.bindWebContentsEvents(tab)

    if (activate || !this.activeTabId) {
      this.activeTabId = id
    }
    this.syncViewAttachment()
    this.emitStateChanged()
    return tab
  }

  private bindWebContentsEvents(tab: ManagedTab): void {
    const wc = tab.view.webContents

    const syncNavFlags = () => {
      if (wc.isDestroyed()) return
      tab.info.canGoBack = wc.navigationHistory.canGoBack()
      tab.info.canGoForward = wc.navigationHistory.canGoForward()
      const currentUrl = wc.getURL()
      if (currentUrl) {
        tab.info.url = currentUrl
      }
      const currentTitle = wc.getTitle()
      if (currentTitle) {
        tab.info.title = currentTitle
      }
      tab.info.updatedAt = Date.now()
    }

    // Open popups / target="_blank" in a new TBoat browser tab instead of a rogue Electron window
    wc.setWindowOpenHandler((details) => {
      if (details.url && /^https?:\/\//i.test(details.url)) {
        void this.createTab({ url: details.url, activate: true })
      }
      return { action: 'deny' }
    })

    // Intercept browser shortcuts so Cmd/Ctrl+R, W, L, F, [, ], T control the browser tab instead of TBoat shell
    wc.on('before-input-event', (event: ElectronEvent, input: Input) => {
      if (input.type !== 'keyDown' || input.alt) return
      const mod =
        process.platform === 'darwin'
          ? input.meta && !input.control
          : input.control && !input.meta
      if (!mod) return

      const key = (input.key || '').toLowerCase()
      let action: BrowserShortcutAction | null = null
      if (key === 'r' && input.shift) action = 'hard-reload'
      else if (key === 'r' && !input.shift) action = 'reload'
      else if (key === 'l' && !input.shift) action = 'focus-address-bar'
      else if (key === 'f' && !input.shift) action = 'find'
      else if (key === 'w' && !input.shift) action = 'close-tab'
      else if (key === '[' && !input.shift) action = 'back'
      else if (key === ']' && !input.shift) action = 'forward'
      else if (key === 't' && !input.shift) action = 'new-tab'
      else if (key === 'b' && input.shift) action = 'toggle-browser'

      if (!action) return
      event.preventDefault()

      if (this.options.onShortcut) {
        this.options.onShortcut(action)
      } else {
        // Fallback if no renderer shortcut handler is registered
        if (action === 'reload') void this.reload({ tabId: tab.id })
        else if (action === 'hard-reload') void this.reload({ tabId: tab.id, ignoreCache: true })
        else if (action === 'back') void this.goBack(tab.id)
        else if (action === 'forward') void this.goForward(tab.id)
        else if (action === 'new-tab') void this.createTab({ activate: true })
        else if (action === 'close-tab') void this.closeTab(tab.id)
      }
    })

    wc.on('did-start-loading', () => {
      tab.info.isLoading = true
      tab.info.lastError = null
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    })

    wc.on('did-stop-loading', () => {
      tab.info.isLoading = false
      syncNavFlags()
      this.emitStateChanged()
    })

    wc.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      if (!isInPlace) {
        tab.navGeneration += 1
        tab.lastSnapshotLines = null
        tab.lastSnapshotKey = null
        tab.info.consoleErrorCount = 0
        tab.info.favicon = null
        tab.info.lastError = null
        if (this.grabModeActive && this.grabTabId === tab.id) {
          this.grabModeActive = false
          this.grabTabId = null
        }
      }
      if (url) {
        tab.info.url = url
      }
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    })

    wc.on('did-navigate', (_event, url) => {
      tab.navGeneration += 1
      tab.lastSnapshotLines = null
      tab.lastSnapshotKey = null
      tab.info.url = url || tab.info.url
      syncNavFlags()
      this.recordHistoryVisit(tab.info.url, tab.info.title)
      this.emitStateChanged()
    })

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return
      tab.navGeneration += 1
      tab.info.url = url || tab.info.url
      syncNavFlags()
      this.recordHistoryVisit(tab.info.url, tab.info.title)
      this.emitStateChanged()
    })

    wc.on('page-title-updated', (_event, title) => {
      if (title) {
        tab.info.title = title
        this.updateHistoryTitle(tab.info.url, title)
      }
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    })

    wc.on('page-favicon-updated', (_event, favicons) => {
      if (Array.isArray(favicons) && favicons.length > 0) {
        tab.info.favicon = favicons[0]
        tab.info.updatedAt = Date.now()
        this.emitStateChanged()
      }
    })

    wc.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        // ERR_ABORTED (-3) happens routinely during redirects or manual stop()
        if (!isMainFrame || errorCode === -3) return
        tab.info.isLoading = false
        tab.info.lastError = `${errorDescription || 'Load failed'} (${errorCode})`
        if (validatedURL) {
          tab.info.url = validatedURL
        }
        tab.info.updatedAt = Date.now()
        this.emitStateChanged()
      }
    )

    wc.on(
      'console-message',
      (
        details: ElectronEvent<WebContentsConsoleMessageEventParams>,
        legacyLevel?: number,
        legacyMessage?: string,
        legacyLine?: number,
        legacySourceId?: string
      ) => {
        const hasDetailsObject =
          details &&
          typeof details === 'object' &&
          'message' in details &&
          typeof details.message === 'string'
        const level = mapElectronConsoleLevel(
          hasDetailsObject ? details.level : legacyLevel
        )
        const message = hasDetailsObject
          ? details.message
          : String(legacyMessage ?? '')
        const line = hasDetailsObject ? details.lineNumber : legacyLine
        const source = hasDetailsObject ? details.sourceId : legacySourceId

        const entry: BrowserConsoleEntry = {
          id: `c-${randomUUID().slice(0, 8)}`,
          tabId: tab.id,
          level,
          message,
          source: source || undefined,
          line: typeof line === 'number' && line > 0 ? line : undefined,
          timestamp: Date.now()
        }
        this.pushRingBuffer(tab.consoleLogs, entry)
        if (level === 'error') {
          tab.info.consoleErrorCount += 1
          tab.info.updatedAt = Date.now()
          this.emitStateChanged()
        }
      }
    )

    wc.on('found-in-page', (_event, result) => {
      this.options.onFindResult?.({
        tabId: tab.id,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        query: tab.lastFindQuery,
        finalUpdate: result.finalUpdate
      })
    })

    wc.on('devtools-opened', () => {
      tab.info.devToolsOpen = true
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    })

    wc.on('devtools-closed', () => {
      tab.info.devToolsOpen = false
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    })

    wc.on('destroyed', () => {
      this.webContentsIdToTabId.delete(tab.webContentsId)
      if (this.tabs.has(tab.id)) {
        this.tabs.delete(tab.id)
        if (this.activeTabId === tab.id) {
          const next = Array.from(this.tabs.keys()).pop() ?? null
          this.activeTabId = next
        }
        if (this.grabTabId === tab.id) {
          this.grabModeActive = false
          this.grabTabId = null
        }
        this.syncViewAttachment()
        this.emitStateChanged()
      }
    })
  }

  private resolveUiTab(tabId?: string): ManagedTab | null {
    const id = tabId ?? this.activeTabId
    if (!id) return null
    return this.tabs.get(id) ?? null
  }

  async createTab(input?: BrowserCreateTabInput): Promise<BrowserStateSnapshot> {
    const targetUrl = input?.url ? normalizeBrowserUrl(input.url) : 'about:blank'
    const activate = input?.activate !== false
    const tab = this.createManagedTab(targetUrl, activate)
    if (targetUrl !== 'about:blank') {
      await this.loadUrlSafe(tab, targetUrl)
    }
    return this.getState()
  }

  async closeTab(tabId: string): Promise<BrowserStateSnapshot> {
    const tab = this.tabs.get(tabId)
    if (!tab) return this.getState()

    if (this.grabTabId === tabId) {
      this.grabModeActive = false
      this.grabTabId = null
    }

    // Clear caller affinities pointing to this tab
    for (const [caller, affinity] of this.callerAffinities.entries()) {
      if (affinity.tabId === tabId) {
        this.callerAffinities.delete(caller)
      }
    }

    const keys = Array.from(this.tabs.keys())
    const idx = keys.indexOf(tabId)
    this.tabs.delete(tabId)
    this.webContentsIdToTabId.delete(tab.webContentsId)

    this.detachDebuggerSafe(tab)
    this.detachViewFromWindow(tab.view)

    if (this.activeTabId === tabId) {
      const remaining = Array.from(this.tabs.keys())
      if (remaining.length === 0) {
        this.activeTabId = null
      } else {
        const nextIdx = Math.min(idx, remaining.length - 1)
        this.activeTabId = remaining[Math.max(0, nextIdx)]
      }
    }

    const wc = tab.view.webContents
    if (!wc.isDestroyed()) {
      try {
        if (wc.isDevToolsOpened()) wc.closeDevTools()
      } catch {
        // ignore
      }
      try {
        wc.close({ waitForBeforeUnload: false })
      } catch {
        // ignore
      }
    }

    this.syncViewAttachment()
    this.emitStateChanged()
    return this.getState()
  }

  async activateTab(tabId: string): Promise<BrowserStateSnapshot> {
    if (!this.tabs.has(tabId)) return this.getState()
    if (this.grabModeActive && this.grabTabId && this.grabTabId !== tabId) {
      await this.setGrabMode(false, this.grabTabId)
    }
    this.activeTabId = tabId
    this.syncViewAttachment()
    this.emitStateChanged()
    return this.getState()
  }

  async navigate(url: string, tabId?: string): Promise<BrowserStateSnapshot> {
    const normalized = normalizeBrowserUrl(url)
    let tab = this.resolveUiTab(tabId)
    if (!tab) {
      tab = this.createManagedTab(normalized, true)
    }
    await this.loadUrlSafe(tab, normalized)
    return this.getState()
  }

  async goBack(tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (tab && !tab.view.webContents.isDestroyed() && tab.view.webContents.navigationHistory.canGoBack()) {
      tab.view.webContents.navigationHistory.goBack()
    }
    return this.getState()
  }

  async goForward(tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (tab && !tab.view.webContents.isDestroyed() && tab.view.webContents.navigationHistory.canGoForward()) {
      tab.view.webContents.navigationHistory.goForward()
    }
    return this.getState()
  }

  async reload(options?: BrowserReloadOptions): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(options?.tabId)
    if (tab && !tab.view.webContents.isDestroyed()) {
      if (options?.ignoreCache) {
        tab.view.webContents.reloadIgnoringCache()
      } else {
        tab.view.webContents.reload()
      }
    }
    return this.getState()
  }

  async stop(tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (tab && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.stop()
      tab.info.isLoading = false
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    }
    return this.getState()
  }

  async setZoom(zoomFactor: number, tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (!tab || tab.view.webContents.isDestroyed()) return this.getState()
    const clamped = Math.max(0.25, Math.min(3, Number(zoomFactor) || 1))
    tab.view.webContents.setZoomFactor(clamped)
    tab.info.zoomFactor = clamped
    tab.info.updatedAt = Date.now()
    this.emitStateChanged()
    return this.getState()
  }

  async setViewport(
    preset: BrowserViewportPreset,
    tabId?: string
  ): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (!tab || tab.view.webContents.isDestroyed()) return this.getState()

    const wc = tab.view.webContents
    try {
      if (preset === 'responsive') {
        if (wc.debugger.isAttached()) {
          await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
        }
      } else {
        const metrics = VIEWPORT_METRICS[preset]
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3')
          tab.debuggerAttached = true
        }
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: metrics.width,
          height: metrics.height,
          deviceScaleFactor: metrics.deviceScaleFactor,
          mobile: metrics.mobile
        })
      }
    } catch {
      // Safe fallback: record preset even if CDP override is unavailable on an about:blank / restricted page
    }

    tab.info.viewportPreset = preset
    tab.info.updatedAt = Date.now()
    this.emitStateChanged()
    return this.getState()
  }

  async toggleDevTools(tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (!tab || tab.view.webContents.isDestroyed()) return this.getState()
    const wc = tab.view.webContents
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools()
      tab.info.devToolsOpen = false
    } else {
      wc.openDevTools({ mode: 'detach' })
      tab.info.devToolsOpen = true
    }
    tab.info.updatedAt = Date.now()
    this.emitStateChanged()
    return this.getState()
  }

  async openExternal(tabId?: string): Promise<{ ok: boolean; error?: string }> {
    const tab = this.resolveUiTab(tabId)
    if (!tab) return { ok: false, error: 'No active browser tab.' }
    const url = tab.info.url
    if (!url || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'Only http(s) URLs can be opened externally.' }
    }
    try {
      const { shell } = getElectronRuntime()
      await shell.openExternal(url)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async findInPage(
    query: string,
    options?: BrowserFindInPageOptions
  ): Promise<{ ok: boolean; requestId?: number }> {
    const tab = this.resolveUiTab(options?.tabId)
    if (!tab || tab.view.webContents.isDestroyed()) return { ok: false }
    const trimmed = String(query ?? '')
    tab.lastFindQuery = trimmed
    if (!trimmed) {
      tab.view.webContents.stopFindInPage('clearSelection')
      this.options.onFindResult?.({
        tabId: tab.id,
        activeMatchOrdinal: 0,
        matches: 0,
        query: '',
        finalUpdate: true
      })
      return { ok: true }
    }
    const requestId = tab.view.webContents.findInPage(trimmed, {
      forward: options?.forward ?? true,
      findNext: options?.findNext ?? false,
      matchCase: options?.matchCase ?? false
    })
    return { ok: true, requestId }
  }

  async stopFindInPage(options?: BrowserStopFindInPageOptions): Promise<{ ok: boolean }> {
    const tab = this.resolveUiTab(options?.tabId)
    if (!tab || tab.view.webContents.isDestroyed()) return { ok: false }
    tab.lastFindQuery = ''
    tab.view.webContents.stopFindInPage(options?.action ?? 'clearSelection')
    return { ok: true }
  }

  async setGrabMode(enabled: boolean, tabId?: string): Promise<BrowserStateSnapshot> {
    const tab = this.resolveUiTab(tabId)
    if (!enabled) {
      const prevTab = this.grabTabId ? this.tabs.get(this.grabTabId) : tab
      this.grabModeActive = false
      this.grabTabId = null
      if (prevTab && !prevTab.view.webContents.isDestroyed()) {
        try {
          await prevTab.view.webContents.executeJavaScript(buildStopGrabModeScript(), true)
        } catch {
          // ignore
        }
      }
      this.emitStateChanged()
      return this.getState()
    }

    if (!tab || tab.view.webContents.isDestroyed()) {
      this.grabModeActive = false
      this.grabTabId = null
      this.emitStateChanged()
      return this.getState()
    }

    // Cancel any existing grab session on another tab
    if (this.grabModeActive && this.grabTabId && this.grabTabId !== tab.id) {
      await this.setGrabMode(false, this.grabTabId)
    }

    this.grabModeActive = true
    this.grabTabId = tab.id
    this.emitStateChanged()

    // Launch interactive grab picker asynchronously so setGrabMode(true) returns immediately
    const grabTab = tab
    void grabTab.view.webContents
      .executeJavaScript(buildStartGrabModeScript(), true)
      .then((rawResult: PageGrabResult) => {
        if (this.grabTabId === grabTab.id) {
          this.grabModeActive = false
          this.grabTabId = null
          this.emitStateChanged()
        }
        if (rawResult && !rawResult.cancelled) {
          this.options.onElementGrabbed?.({
            tabId: grabTab.id,
            url: grabTab.info.url,
            title: grabTab.info.title,
            selector: rawResult.selector,
            tagName: rawResult.tagName,
            role: rawResult.role,
            text: rawResult.text,
            htmlSnippet: rawResult.htmlSnippet,
            rect: rawResult.rect
          })
        }
      })
      .catch(() => {
        if (this.grabTabId === grabTab.id) {
          this.grabModeActive = false
          this.grabTabId = null
          this.emitStateChanged()
        }
      })

    return this.getState()
  }

  getConsoleLogs(options?: BrowserConsoleLogsOptions): BrowserConsoleEntry[] {
    const tab = this.resolveUiTab(options?.tabId)
    if (!tab) return []
    const filtered = options?.level
      ? tab.consoleLogs.filter((entry) => entry.level === options.level)
      : tab.consoleLogs
    const limit = Math.max(1, Math.min(RING_BUFFER_CAP, options?.limit ?? 200))
    return filtered.slice(-limit).map((entry) => ({ ...entry }))
  }

  clearConsoleLogs(tabId?: string): { ok: boolean } {
    const tab = this.resolveUiTab(tabId)
    if (!tab) return { ok: false }
    tab.consoleLogs.length = 0
    tab.info.consoleErrorCount = 0
    tab.info.updatedAt = Date.now()
    this.emitStateChanged()
    return { ok: true }
  }

  getNetworkLogs(options?: BrowserNetworkLogsOptions): BrowserNetworkEntry[] {
    const tab = this.resolveUiTab(options?.tabId)
    if (!tab) return []
    const limit = Math.max(1, Math.min(RING_BUFFER_CAP, options?.limit ?? 200))
    return tab.networkLogs.slice(-limit).map((entry) => ({ ...entry }))
  }

  clearNetworkLogs(tabId?: string): { ok: boolean } {
    const tab = this.resolveUiTab(tabId)
    if (!tab) return { ok: false }
    tab.networkLogs.length = 0
    return { ok: true }
  }

  // ─── Internal Helpers for AI Automation ─────────────────────────────────

  private async loadUrlSafe(tab: ManagedTab, url: string): Promise<void> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) return
    tab.info.url = url
    tab.info.lastError = null
    tab.info.updatedAt = Date.now()
    this.emitStateChanged()
    try {
      await wc.loadURL(url)
    } catch (err) {
      // ERR_ABORTED (-3) happens on fast redirects; ignore unless tab recorded a real load error
      const code =
        err && typeof err === 'object' && 'code' in err ? String(err.code) : ''
      if (code !== 'ERR_ABORTED') {
        tab.info.lastError = err instanceof Error ? err.message : String(err)
        tab.info.isLoading = false
        tab.info.updatedAt = Date.now()
        this.emitStateChanged()
      }
    }
  }

  private detachDebuggerSafe(tab: ManagedTab): void {
    const wc = tab.view.webContents
    if (!tab.debuggerAttached || wc.isDestroyed()) return
    tab.debuggerAttached = false
    try {
      if (wc.debugger.isAttached()) {
        wc.debugger.detach()
      }
    } catch {
      // ignore
    }
  }

  private getPreferredTabId(callerId?: string): string | null {
    if (callerId) {
      const affinity = this.callerAffinities.get(callerId)
      if (affinity && affinity.expiresAt > Date.now() && this.tabs.has(affinity.tabId)) {
        return affinity.tabId
      }
      if (affinity) {
        this.callerAffinities.delete(callerId)
      }
    }
    return this.activeTabId && this.tabs.has(this.activeTabId) ? this.activeTabId : null
  }

  private touchCallerAffinity(callerId: string | undefined, tab: ManagedTab): void {
    const now = Date.now()
    if (callerId) {
      this.callerAffinities.set(callerId, {
        tabId: tab.id,
        expiresAt: now + AI_TAB_AFFINITY_MS
      })
    }
    tab.info.aiControlledAt = now
    tab.info.updatedAt = now
  }

  private resolveAiTab(tabId?: string, callerId?: string): ManagedTab {
    if (tabId) {
      const explicit = this.tabs.get(tabId)
      if (!explicit || explicit.view.webContents.isDestroyed()) {
        throw new BrowserControlError(
          'browser_tab_not_found',
          `Browser tab "${tabId}" was not found.`
        )
      }
      this.touchCallerAffinity(callerId, explicit)
      return explicit
    }

    const preferredId = this.getPreferredTabId(callerId)
    if (preferredId) {
      const tab = this.tabs.get(preferredId)
      if (tab && !tab.view.webContents.isDestroyed()) {
        this.touchCallerAffinity(callerId, tab)
        return tab
      }
    }

    throw new BrowserControlError(
      'browser_no_tab',
      'No open browser tab is available. Call browser_open_url or browser_navigate first.'
    )
  }

  private async withAiActivity<T>(
    action: string,
    detail: string | null,
    tabId: string | null,
    fn: () => Promise<T>
  ): Promise<T> {
    if (this.aiActivityClearTimer) {
      clearTimeout(this.aiActivityClearTimer)
      this.aiActivityClearTimer = null
    }
    const now = Date.now()
    this.aiInFlightCount += 1
    this.aiActivity = {
      active: true,
      action,
      detail,
      tabId,
      startedAt: this.aiActivity?.active ? this.aiActivity.startedAt : now,
      updatedAt: now
    }
    this.emitStateChanged()

    try {
      return await fn()
    } finally {
      this.aiInFlightCount = Math.max(0, this.aiInFlightCount - 1)
      if (this.aiInFlightCount === 0 && this.aiActivity) {
        this.aiActivity = {
          ...this.aiActivity,
          active: false,
          updatedAt: Date.now()
        }
        this.emitStateChanged()
        this.aiActivityClearTimer = setTimeout(() => {
          this.aiActivityClearTimer = null
          if (this.aiInFlightCount === 0) {
            this.aiActivity = null
            this.emitStateChanged()
          }
        }, AI_ACTIVITY_CLEAR_DELAY_MS)
        this.aiActivityClearTimer.unref?.()
      }
    }
  }

  private assertExpectedUrl(tab: ManagedTab, expectUrl?: string): void {
    if (!expectUrl) return
    const currentUrl = tab.view.webContents.isDestroyed()
      ? tab.info.url
      : tab.view.webContents.getURL() || tab.info.url
    let normalizedExpected = expectUrl
    try {
      normalizedExpected = normalizeBrowserUrl(expectUrl, { allowSearch: false })
    } catch {
      // compare raw string directly
    }
    if (currentUrl !== expectUrl && currentUrl !== normalizedExpected) {
      throw new BrowserControlError(
        'browser_expected_url_mismatch',
        `Expected tab URL "${expectUrl}", but current URL is "${currentUrl}".`,
        { expectedUrl: expectUrl, actualUrl: currentUrl }
      )
    }
  }

  private captureBaseline(tab: ManagedTab): ActionBaseline {
    return {
      tabIds: new Set(this.tabs.keys()),
      navGen: tab.navGeneration,
      consoleErrorTotal: tab.consoleLogs.reduce(
        (count, entry) => (entry.level === 'error' ? count + 1 : count),
        0
      )
    }
  }

  private async waitForStopLoading(wc: WebContents, timeoutMs: number): Promise<boolean> {
    if (wc.isDestroyed() || !wc.isLoading()) return true
    return await new Promise<boolean>((resolve) => {
      let done = false
      const finish = (settled: boolean) => {
        if (done) return
        done = true
        clearTimeout(timer)
        wc.off('did-stop-loading', onStop)
        wc.off('did-fail-load', onFail)
        wc.off('destroyed', onDestroyed)
        resolve(settled)
      }
      const onStop = () => finish(true)
      const onFail = () => finish(true)
      const onDestroyed = () => finish(false)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      wc.on('did-stop-loading', onStop)
      wc.on('did-fail-load', onFail)
      wc.on('destroyed', onDestroyed)
    })
  }

  private async settleAndCollectEffects(
    tab: ManagedTab,
    baseline: ActionBaseline
  ): Promise<BrowserEffects> {
    const wc = tab.view.webContents
    let settled = true

    await delay(50)

    if (!wc.isDestroyed() && (wc.isLoading() || tab.info.isLoading || tab.navGeneration !== baseline.navGen)) {
      settled = await this.waitForStopLoading(wc, NAV_SETTLE_TIMEOUT_MS)
    }

    if (!wc.isDestroyed() && !wc.isLoading()) {
      try {
        const quiet = (await wc.executeJavaScript(
          buildDomQuietWaitScript(180, 750),
          true
        )) as { settled?: boolean } | null
        if (quiet && quiet.settled === false) {
          settled = false
        }
      } catch {
        // Page may still be navigating or on a restricted error page
      }
    }

    const newTabs: Array<{ id: string; url: string; title: string }> = []
    for (const [id, candidate] of this.tabs.entries()) {
      if (!baseline.tabIds.has(id)) {
        newTabs.push({
          id,
          url: candidate.info.url,
          title: candidate.info.title
        })
      }
    }

    const errorEntries = tab.consoleLogs.filter((entry) => entry.level === 'error')
    const newErrors = errorEntries
      .slice(baseline.consoleErrorTotal)
      .slice(-5)
      .map((entry) => entry.message)

    const currentUrl = wc.isDestroyed() ? tab.info.url : wc.getURL() || tab.info.url
    const currentTitle = wc.isDestroyed() ? tab.info.title : wc.getTitle() || tab.info.title

    const effects: BrowserEffects = {
      settled,
      loading: wc.isDestroyed() ? false : wc.isLoading(),
      url: currentUrl,
      title: currentTitle
    }
    if (tab.info.lastError) {
      effects.loadError = tab.info.lastError
    }
    if (newErrors.length > 0) {
      effects.consoleErrors = newErrors
    }
    if (newTabs.length > 0) {
      effects.newTabs = newTabs
    }
    return effects
  }

  private async resolveTargetOnPage(
    tab: ManagedTab,
    args: { ref?: string; selector?: string; scrollIntoView?: boolean; requireInteractable?: boolean }
  ): Promise<Extract<PageResolveResult, { ok: true }>> {
    const wc = tab.view.webContents
    const result = (await wc.executeJavaScript(
      buildResolveTargetScript({
        gen: tab.navGeneration,
        ref: args.ref,
        selector: args.selector,
        scrollIntoView: args.scrollIntoView,
        requireInteractable: args.requireInteractable
      }),
      true
    )) as PageResolveResult

    if (!result || !result.ok) {
      const code = (result?.code || 'browser_element_not_found') as BrowserControlErrorCode
      throw new BrowserControlError(code, result?.message || 'Failed to resolve target element.')
    }
    return result
  }

  private toDipInputCoords(wc: WebContents, x: number, y: number): { x: number; y: number } {
    const tabZoom = wc.isDestroyed() ? 1 : wc.getZoomFactor() || 1
    return scaleCssCoordsToDip(x, y, tabZoom)
  }

  private async showAiCursor(
    tab: ManagedTab,
    x: number,
    y: number,
    rect: { x: number; y: number; width: number; height: number } | null,
    mode: 'click' | 'hover' | 'fill' | 'select'
  ): Promise<void> {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) return
    try {
      await wc.executeJavaScript(buildAiCursorScript({ x, y, rect, mode }), true)
    } catch {
      // Visual cursor overlay is best-effort
    }
  }

  // ─── AI Automation API (20 Tools) ───────────────────────────────────────

  async aiListTabs(callerId?: string): Promise<AiListTabsResult> {
    return {
      tabs: Array.from(this.tabs.values()).map((tab) => ({ ...tab.info })),
      activeTabId: this.activeTabId,
      preferredTabId: this.getPreferredTabId(callerId)
    }
  }

  async aiOpenUrl(args: AiOpenUrlArgs, callerId?: string): Promise<AiOpenUrlResult> {
    const normalized = normalizeBrowserUrl(args.url, { allowSearch: false })
    const activate = args.activate !== false

    return await this.withAiActivity('open_url', normalized, null, async () => {
      let tab: ManagedTab | null = null
      let created = false

      if (args.newTab) {
        tab = this.createManagedTab(normalized, activate)
        created = true
      } else {
        const preferredId = this.getPreferredTabId(callerId)
        if (preferredId) {
          tab = this.tabs.get(preferredId) ?? null
        }
        if (!tab) {
          tab = this.createManagedTab(normalized, activate)
          created = true
        } else if (activate && this.activeTabId !== tab.id) {
          this.activeTabId = tab.id
          this.syncViewAttachment()
        }
      }

      this.touchCallerAffinity(callerId, tab)
      if (this.aiActivity) {
        this.aiActivity.tabId = tab.id
        this.emitStateChanged()
      }

      const baseline = this.captureBaseline(tab)
      await this.loadUrlSafe(tab, normalized)
      const effects = await this.settleAndCollectEffects(tab, baseline)

      return {
        tabId: tab.id,
        url: effects.url,
        title: effects.title,
        created,
        effects
      }
    })
  }

  async aiNavigate(args: AiNavigateArgs, callerId?: string): Promise<AiNavigateResult> {
    const normalized = normalizeBrowserUrl(args.url, { allowSearch: false })

    return await this.withAiActivity('navigate', normalized, args.tabId ?? null, async () => {
      let tab: ManagedTab
      if (args.tabId) {
        tab = this.resolveAiTab(args.tabId, callerId)
      } else {
        const preferredId = this.getPreferredTabId(callerId)
        if (preferredId && this.tabs.has(preferredId)) {
          tab = this.tabs.get(preferredId)!
          this.touchCallerAffinity(callerId, tab)
        } else {
          tab = this.createManagedTab(normalized, true)
          this.touchCallerAffinity(callerId, tab)
        }
      }

      if (this.aiActivity) {
        this.aiActivity.tabId = tab.id
        this.emitStateChanged()
      }

      const baseline = this.captureBaseline(tab)
      await this.loadUrlSafe(tab, normalized)
      const effects = await this.settleAndCollectEffects(tab, baseline)

      return {
        tabId: tab.id,
        url: effects.url,
        title: effects.title,
        effects
      }
    })
  }

  async aiBack(args?: AiHistoryNavArgs, callerId?: string): Promise<AiHistoryNavResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    return await this.withAiActivity('back', tab.info.url, tab.id, async () => {
      const wc = tab.view.webContents
      const baseline = this.captureBaseline(tab)
      let navigated = false
      if (wc.navigationHistory.canGoBack()) {
        wc.navigationHistory.goBack()
        navigated = true
      }
      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        navigated,
        url: effects.url,
        title: effects.title,
        effects
      }
    })
  }

  async aiForward(args?: AiHistoryNavArgs, callerId?: string): Promise<AiHistoryNavResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    return await this.withAiActivity('forward', tab.info.url, tab.id, async () => {
      const wc = tab.view.webContents
      const baseline = this.captureBaseline(tab)
      let navigated = false
      if (wc.navigationHistory.canGoForward()) {
        wc.navigationHistory.goForward()
        navigated = true
      }
      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        navigated,
        url: effects.url,
        title: effects.title,
        effects
      }
    })
  }

  async aiReload(args?: AiReloadArgs, callerId?: string): Promise<AiReloadResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    return await this.withAiActivity('reload', tab.info.url, tab.id, async () => {
      const wc = tab.view.webContents
      const baseline = this.captureBaseline(tab)
      if (args?.ignoreCache) {
        wc.reloadIgnoringCache()
      } else {
        wc.reload()
      }
      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        url: effects.url,
        title: effects.title,
        effects
      }
    })
  }

  async aiSnapshot(args?: AiSnapshotArgs, callerId?: string): Promise<AiSnapshotResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    return await this.withAiActivity('snapshot', args?.selector ?? tab.info.url, tab.id, async () => {
      const script = buildDomSnapshotScript({
        gen: tab.navGeneration,
        selector: args?.selector,
        interactiveOnly: args?.interactiveOnly,
        compact: args?.compact,
        maxLength: args?.maxLength,
        includeUrls: args?.includeUrls
      })
      const raw = (await tab.view.webContents.executeJavaScript(
        script,
        true
      )) as PageSnapshotScriptResult

      if (!raw || !raw.ok) {
        const code = (raw?.code || 'browser_eval_error') as BrowserControlErrorCode
        throw new BrowserControlError(code, raw?.message || 'Failed to capture DOM snapshot.')
      }

      const scopeKey = JSON.stringify({
        gen: tab.navGeneration,
        selector: args?.selector ?? null,
        interactiveOnly: Boolean(args?.interactiveOnly),
        compact: args?.compact !== false,
        includeUrls: Boolean(args?.includeUrls)
      })

      const prevLines = tab.lastSnapshotKey === scopeKey ? tab.lastSnapshotLines : null
      tab.lastSnapshotKey = scopeKey
      tab.lastSnapshotLines = raw.lines
      tab.snapshotRevision += 1

      if (args?.delta && prevLines) {
        const diff = computeSnapshotDelta(prevLines, raw.lines)
        return {
          tabId: tab.id,
          url: raw.url,
          title: raw.title,
          revision: tab.snapshotRevision,
          gen: raw.gen,
          delta: true,
          unchanged: diff.unchanged,
          snapshot: diff.summary,
          refCount: raw.refCount,
          clickableFallbackCount: raw.clickableFallbackCount,
          truncated: raw.truncated,
          viewport: raw.viewport
        }
      }

      return {
        tabId: tab.id,
        url: raw.url,
        title: raw.title,
        revision: tab.snapshotRevision,
        gen: raw.gen,
        delta: false,
        unchanged: false,
        snapshot: raw.text,
        refCount: raw.refCount,
        clickableFallbackCount: raw.clickableFallbackCount,
        truncated: raw.truncated,
        viewport: raw.viewport
      }
    })
  }

  async aiScreenshot(args?: AiScreenshotArgs, callerId?: string): Promise<AiScreenshotResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    return await this.withAiActivity('screenshot', tab.info.url, tab.id, async () => {
      const format = args?.format === 'jpeg' ? 'jpeg' : 'png'
      const quality = Math.max(10, Math.min(100, Math.round(args?.quality ?? 85)))
      const mimeType: 'image/png' | 'image/jpeg' = format === 'jpeg' ? 'image/jpeg' : 'image/png'
      const wc = tab.view.webContents

      let buf: Buffer | null = null
      let width = 0
      let height = 0

      try {
        const image = await wc.capturePage()
        if (image && !image.isEmpty()) {
          const size = image.getSize()
          width = size.width
          height = size.height
          buf = format === 'jpeg' ? image.toJPEG(quality) : image.toPNG()
        }
      } catch {
        // Fallback to CDP below
      }

      if (!buf || buf.length === 0) {
        let attachedHere = false
        try {
          if (!wc.debugger.isAttached()) {
            wc.debugger.attach('1.3')
            tab.debuggerAttached = true
            attachedHere = true
          }
          const cdpRes = (await wc.debugger.sendCommand('Page.captureScreenshot', {
            format,
            ...(format === 'jpeg' ? { quality } : {})
          })) as { data?: string }
          if (cdpRes?.data) {
            buf = Buffer.from(cdpRes.data, 'base64')
          }
          const dims = (await wc.executeJavaScript(
            '({ width: window.innerWidth || 0, height: window.innerHeight || 0 })',
            true
          )) as { width: number; height: number } | null
          if (dims) {
            width = dims.width
            height = dims.height
          }
        } catch (err) {
          throw new BrowserControlError(
            'browser_eval_error',
            `Failed to capture screenshot: ${err instanceof Error ? err.message : String(err)}`
          )
        } finally {
          if (attachedHere && tab.info.viewportPreset === 'responsive') {
            this.detachDebuggerSafe(tab)
          }
        }
      }

      if (!buf || buf.length === 0) {
        throw new BrowserControlError('browser_eval_error', 'Captured screenshot buffer was empty.')
      }

      const dir = path.join(os.tmpdir(), 'tboat-browser-screenshots')
      await mkdir(dir, { recursive: true })
      const ext = format === 'jpeg' ? 'jpg' : 'png'
      const filePath = path.join(dir, `shot-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`)
      await writeFile(filePath, buf)

      return {
        tabId: tab.id,
        path: filePath,
        base64: buf.toString('base64'),
        mimeType,
        width,
        height,
        url: wc.getURL() || tab.info.url,
        title: wc.getTitle() || tab.info.title
      }
    })
  }

  async aiClick(args: AiClickArgs, callerId?: string): Promise<AiClickResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)
    this.assertExpectedUrl(tab, args.expectUrl)

    const detail = args.ref || args.selector || (args.x !== undefined && args.y !== undefined ? `(${args.x}, ${args.y})` : 'element')
    return await this.withAiActivity('click', detail, tab.id, async () => {
      const wc = tab.view.webContents
      const button = args.button ?? 'left'
      const doubleClick = Boolean(args.doubleClick)
      let x: number
      let y: number
      let rect: { x: number; y: number; width: number; height: number } | null = null

      if (args.ref || args.selector) {
        const resolved = await this.resolveTargetOnPage(tab, {
          ref: args.ref,
          selector: args.selector,
          scrollIntoView: true,
          requireInteractable: true
        })
        x = resolved.x
        y = resolved.y
        rect = resolved.rect
      } else if (typeof args.x === 'number' && typeof args.y === 'number') {
        x = Math.round(args.x)
        y = Math.round(args.y)
      } else {
        throw new BrowserControlError(
          'browser_invalid_args',
          'browser_click requires ref, selector, or numeric (x, y) coordinates.'
        )
      }

      const baseline = this.captureBaseline(tab)
      await this.showAiCursor(tab, x, y, rect, 'click')
      await delay(120)

      const dip = this.toDipInputCoords(wc, x, y)
      const moveEvent: MouseInputEvent = { type: 'mouseMove', x: dip.x, y: dip.y }
      wc.sendInputEvent(moveEvent)
      wc.sendInputEvent({ type: 'mouseDown', x: dip.x, y: dip.y, button, clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: dip.x, y: dip.y, button, clickCount: 1 })

      if (doubleClick) {
        await delay(40)
        wc.sendInputEvent({ type: 'mouseDown', x: dip.x, y: dip.y, button, clickCount: 2 })
        wc.sendInputEvent({ type: 'mouseUp', x: dip.x, y: dip.y, button, clickCount: 2 })
      }

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        clicked: {
          x,
          y,
          ...(args.ref ? { ref: args.ref } : {}),
          ...(args.selector ? { selector: args.selector } : {}),
          button,
          doubleClick
        },
        effects
      }
    })
  }

  async aiFill(args: AiFillArgs, callerId?: string): Promise<AiFillResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)
    this.assertExpectedUrl(tab, args.expectUrl)

    if (!args.ref && !args.selector) {
      throw new BrowserControlError(
        'browser_invalid_args',
        'browser_fill requires either ref (@eN) or selector.'
      )
    }

    return await this.withAiActivity('fill', args.ref || args.selector || null, tab.id, async () => {
      const baseline = this.captureBaseline(tab)
      const result = (await tab.view.webContents.executeJavaScript(
        buildFillElementScript({
          gen: tab.navGeneration,
          ref: args.ref,
          selector: args.selector,
          value: args.value,
          clear: args.clear,
          submit: args.submit
        }),
        true
      )) as PageFillResult

      if (!result || !result.ok) {
        const code = (result?.code || 'browser_element_not_interactable') as BrowserControlErrorCode
        throw new BrowserControlError(code, result?.message || 'Failed to fill target element.')
      }

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        filled: true,
        submitted: Boolean(result.submitted),
        effects
      }
    })
  }

  async aiType(args: AiTypeArgs, callerId?: string): Promise<AiTypeResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)
    this.assertExpectedUrl(tab, args.expectUrl)

    return await this.withAiActivity('type', args.ref || args.selector || 'focused element', tab.id, async () => {
      const wc = tab.view.webContents
      const baseline = this.captureBaseline(tab)

      if (args.ref || args.selector) {
        const resolved = await this.resolveTargetOnPage(tab, {
          ref: args.ref,
          selector: args.selector,
          scrollIntoView: true,
          requireInteractable: true
        })
        await this.showAiCursor(tab, resolved.x, resolved.y, resolved.rect, 'fill')
        const dip = this.toDipInputCoords(wc, resolved.x, resolved.y)
        wc.sendInputEvent({ type: 'mouseMove', x: dip.x, y: dip.y })
        wc.sendInputEvent({ type: 'mouseDown', x: dip.x, y: dip.y, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: dip.x, y: dip.y, button: 'left', clickCount: 1 })
        await delay(40)
      }

      const delayMs = Math.max(0, Math.min(250, Math.round(args.delayMs ?? 0)))
      if (delayMs > 0) {
        for (const ch of args.text) {
          await wc.insertText(ch)
          await delay(delayMs)
        }
      } else {
        await wc.insertText(args.text)
      }

      if (args.submit) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      }

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        typedLength: args.text.length,
        submitted: Boolean(args.submit),
        effects
      }
    })
  }

  async aiPress(args: AiPressArgs, callerId?: string): Promise<AiPressResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)

    return await this.withAiActivity('press', args.key, tab.id, async () => {
      const wc = tab.view.webContents
      const baseline = this.captureBaseline(tab)

      if (args.ref || args.selector) {
        const resolved = await this.resolveTargetOnPage(tab, {
          ref: args.ref,
          selector: args.selector,
          scrollIntoView: true,
          requireInteractable: true
        })
        const dip = this.toDipInputCoords(wc, resolved.x, resolved.y)
        wc.sendInputEvent({ type: 'mouseMove', x: dip.x, y: dip.y })
        wc.sendInputEvent({ type: 'mouseDown', x: dip.x, y: dip.y, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: dip.x, y: dip.y, button: 'left', clickCount: 1 })
        await delay(30)
      }

      const { keyCode, printableChar } = normalizeElectronKeyCode(args.key)
      const mods = mapModifiers(args.modifiers)
      const hasCommandModifier = Boolean(
        mods?.some((m) => m === 'control' || m === 'meta' || m === 'alt')
      )

      wc.sendInputEvent({ type: 'keyDown', keyCode, ...(mods ? { modifiers: mods } : {}) })
      if (printableChar && !hasCommandModifier) {
        wc.sendInputEvent({ type: 'char', keyCode: printableChar, ...(mods ? { modifiers: mods } : {}) })
      }
      wc.sendInputEvent({ type: 'keyUp', keyCode, ...(mods ? { modifiers: mods } : {}) })

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        key: args.key,
        effects
      }
    })
  }

  async aiSelect(args: AiSelectArgs, callerId?: string): Promise<AiSelectResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)

    if (!args.ref && !args.selector) {
      throw new BrowserControlError(
        'browser_invalid_args',
        'browser_select requires either ref (@eN) or selector.'
      )
    }

    return await this.withAiActivity('select', args.ref || args.selector || null, tab.id, async () => {
      const baseline = this.captureBaseline(tab)
      const result = (await tab.view.webContents.executeJavaScript(
        buildSelectOptionScript({
          gen: tab.navGeneration,
          ref: args.ref,
          selector: args.selector,
          value: args.value,
          label: args.label,
          index: args.index
        }),
        true
      )) as PageSelectResult

      if (!result || !result.ok) {
        const code = (result?.code || 'browser_element_not_interactable') as BrowserControlErrorCode
        throw new BrowserControlError(code, result?.message || 'Failed to select option.')
      }

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        selected: {
          value: result.value,
          label: result.label
        },
        effects
      }
    })
  }

  async aiHover(args: AiHoverArgs, callerId?: string): Promise<AiHoverResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)

    return await this.withAiActivity('hover', args.ref || args.selector || null, tab.id, async () => {
      let x: number
      let y: number
      let rect: { x: number; y: number; width: number; height: number } | null = null

      if (args.ref || args.selector) {
        const resolved = await this.resolveTargetOnPage(tab, {
          ref: args.ref,
          selector: args.selector,
          scrollIntoView: true,
          requireInteractable: true
        })
        x = resolved.x
        y = resolved.y
        rect = resolved.rect
      } else if (typeof args.x === 'number' && typeof args.y === 'number') {
        x = Math.round(args.x)
        y = Math.round(args.y)
      } else {
        throw new BrowserControlError(
          'browser_invalid_args',
          'browser_hover requires ref, selector, or numeric (x, y) coordinates.'
        )
      }

      const baseline = this.captureBaseline(tab)
      await this.showAiCursor(tab, x, y, rect, 'hover')
      const dip = this.toDipInputCoords(tab.view.webContents, x, y)
      tab.view.webContents.sendInputEvent({ type: 'mouseMove', x: dip.x, y: dip.y })
      const effects = await this.settleAndCollectEffects(tab, baseline)

      return {
        tabId: tab.id,
        hovered: { x, y },
        effects
      }
    })
  }

  async aiScroll(args?: AiScrollArgs, callerId?: string): Promise<AiScrollResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)

    return await this.withAiActivity('scroll', args?.direction ?? 'down', tab.id, async () => {
      const baseline = this.captureBaseline(tab)
      const result = (await tab.view.webContents.executeJavaScript(
        buildScrollScript({
          gen: tab.navGeneration,
          ref: args?.ref,
          selector: args?.selector,
          direction: args?.direction,
          amount: args?.amount,
          x: args?.x,
          y: args?.y
        }),
        true
      )) as PageScrollResult

      if (!result || !result.ok) {
        const code = (result?.code || 'browser_element_not_found') as BrowserControlErrorCode
        throw new BrowserControlError(code, result?.message || 'Scroll failed.')
      }

      const effects = await this.settleAndCollectEffects(tab, baseline)
      return {
        tabId: tab.id,
        scrollX: result.scrollX,
        scrollY: result.scrollY,
        scrollWidth: result.scrollWidth,
        scrollHeight: result.scrollHeight,
        viewportWidth: result.viewportWidth,
        viewportHeight: result.viewportHeight,
        effects
      }
    })
  }

  async aiWait(args?: AiWaitArgs, callerId?: string): Promise<AiWaitResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    const timeoutMs = Math.max(100, Math.min(60_000, Math.round(args?.timeoutMs ?? 10_000)))
    const hasCondition = Boolean(args?.text || args?.selector || args?.url || args?.loadState)

    return await this.withAiActivity(
      'wait',
      args?.selector || args?.text || args?.url || args?.loadState || `${timeoutMs}ms`,
      tab.id,
      async () => {
        const startedAt = Date.now()
        const wc = tab.view.webContents

        if (!hasCondition) {
          const waitDuration = Math.min(timeoutMs, 10_000)
          await delay(waitDuration)
          const check = (await wc
            .executeJavaScript(buildWaitCheckScript({}), true)
            .catch(() => null)) as PageWaitCheckResult | null
          return {
            tabId: tab.id,
            matched: true,
            elapsedMs: Date.now() - startedAt,
            url: check?.url || wc.getURL() || tab.info.url,
            title: check?.title || wc.getTitle() || tab.info.title,
            readyState: check?.readyState || 'complete'
          }
        }

        const deadline = startedAt + timeoutMs
        let lastCheck: PageWaitCheckResult | null = null

        while (Date.now() <= deadline) {
          if (wc.isDestroyed()) {
            throw new BrowserControlError('browser_tab_not_found', 'Tab was closed while waiting.')
          }
          try {
            const check = (await wc.executeJavaScript(
              buildWaitCheckScript({
                text: args?.text,
                selector: args?.selector,
                url: args?.url,
                loadState: args?.loadState
              }),
              true
            )) as PageWaitCheckResult
            lastCheck = check
            if (check?.matched) {
              return {
                tabId: tab.id,
                matched: true,
                elapsedMs: Date.now() - startedAt,
                url: check.url,
                title: check.title,
                readyState: check.readyState
              }
            }
          } catch {
            // Page may be mid-navigation; retry until deadline
          }
          await delay(100)
        }

        throw new BrowserControlError(
          'browser_timeout',
          `Timed out after ${timeoutMs}ms waiting for condition.`,
          {
            timeoutMs,
            text: args?.text,
            selector: args?.selector,
            url: args?.url,
            loadState: args?.loadState,
            lastUrl: lastCheck?.url || tab.info.url,
            lastReadyState: lastCheck?.readyState || null
          }
        )
      }
    )
  }

  async aiEval(args: AiEvalArgs, callerId?: string): Promise<AiEvalResult> {
    const tab = this.resolveAiTab(args.tabId, callerId)

    return await this.withAiActivity('eval', null, tab.id, async () => {
      const wc = tab.view.webContents
      const raw = (await wc.executeJavaScript(
        buildSafeEvalScript(args.expression, args.awaitPromise !== false),
        true
      )) as PageEvalScriptResult | PageEvalScriptError

      if (!raw || !raw.ok) {
        throw new BrowserControlError(
          'browser_eval_error',
          raw?.message || 'JavaScript evaluation failed.'
        )
      }

      return {
        tabId: tab.id,
        value: raw.value,
        type: raw.type,
        url: wc.getURL() || tab.info.url,
        title: wc.getTitle() || tab.info.title
      }
    })
  }

  async aiGetText(args?: AiGetTextArgs, callerId?: string): Promise<AiGetTextResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)

    return await this.withAiActivity('get_text', args?.ref || args?.selector || 'page', tab.id, async () => {
      const wc = tab.view.webContents
      const result = (await wc.executeJavaScript(
        buildGetTextScript({
          gen: tab.navGeneration,
          ref: args?.ref,
          selector: args?.selector,
          maxLength: args?.maxLength
        }),
        true
      )) as PageTextResult

      if (!result || !result.ok) {
        const code = (result?.code || 'browser_element_not_found') as BrowserControlErrorCode
        throw new BrowserControlError(code, result?.message || 'Failed to read text.')
      }

      return {
        tabId: tab.id,
        text: result.text,
        length: result.length,
        truncated: result.truncated,
        url: wc.getURL() || tab.info.url,
        title: wc.getTitle() || tab.info.title
      }
    })
  }

  async aiConsole(args?: AiConsoleArgs, callerId?: string): Promise<AiConsoleResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    const filtered = args?.level
      ? tab.consoleLogs.filter((entry) => entry.level === args.level)
      : tab.consoleLogs
    const limit = Math.max(1, Math.min(RING_BUFFER_CAP, args?.limit ?? 100))
    const entries = filtered.slice(-limit).map((entry) => ({ ...entry }))
    const total = filtered.length

    if (args?.clear) {
      tab.consoleLogs.length = 0
      tab.info.consoleErrorCount = 0
      tab.info.updatedAt = Date.now()
      this.emitStateChanged()
    }

    return {
      tabId: tab.id,
      entries,
      total
    }
  }

  async aiNetwork(args?: AiNetworkArgs, callerId?: string): Promise<AiNetworkResult> {
    const tab = this.resolveAiTab(args?.tabId, callerId)
    let filtered = tab.networkLogs
    if (typeof args?.status === 'number') {
      filtered = filtered.filter((entry) => entry.status === args.status)
    }
    if (args?.failedOnly) {
      filtered = filtered.filter(
        (entry) => entry.ok === false || Boolean(entry.error) || (entry.status !== undefined && entry.status >= 400)
      )
    }
    if (args?.urlIncludes) {
      const needle = args.urlIncludes.toLowerCase()
      filtered = filtered.filter((entry) => entry.url.toLowerCase().includes(needle))
    }
    const limit = Math.max(1, Math.min(RING_BUFFER_CAP, args?.limit ?? 100))
    const entries = filtered.slice(-limit).map((entry) => ({ ...entry }))
    const total = filtered.length

    if (args?.clear) {
      tab.networkLogs.length = 0
    }

    return {
      tabId: tab.id,
      entries,
      total
    }
  }

  // ─── Disposal ───────────────────────────────────────────────────────────

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    if (this.aiActivityClearTimer) {
      clearTimeout(this.aiActivityClearTimer)
      this.aiActivityClearTimer = null
    }
    if (this.historySaveTimer) {
      clearTimeout(this.historySaveTimer)
      this.historySaveTimer = null
      void this.flushHistory()
    }

    if (this.browserSession && this.webRequestHooked) {
      try {
        this.browserSession.webRequest.onBeforeRequest(null)
        this.browserSession.webRequest.onCompleted(null)
        this.browserSession.webRequest.onErrorOccurred(null)
      } catch {
        // ignore
      }
      this.webRequestHooked = false
    }

    for (const tab of this.tabs.values()) {
      this.detachDebuggerSafe(tab)
      this.detachViewFromWindow(tab.view)
      const wc = tab.view.webContents
      if (!wc.isDestroyed()) {
        try {
          if (wc.isDevToolsOpened()) wc.closeDevTools()
        } catch {
          // ignore
        }
        try {
          wc.close({ waitForBeforeUnload: false })
        } catch {
          // ignore
        }
      }
    }

    this.tabs.clear()
    this.webContentsIdToTabId.clear()
    this.pendingRequests.clear()
    this.callerAffinities.clear()
    this.activeTabId = null
    this.currentBounds = null
    this.visible = false
    this.grabModeActive = false
    this.grabTabId = null
    this.aiActivity = null
  }
}
