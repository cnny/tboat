import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Code2,
  Crosshair,
  ExternalLink,
  Globe,
  Laptop,
  Loader2,
  Lock,
  Maximize2,
  Monitor,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Smartphone,
  Tablet,
  Terminal as TerminalIcon,
  Trash2,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type {
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserFindState,
  BrowserHistorySuggestion,
  BrowserNetworkEntry,
  BrowserStateSnapshot,
  BrowserTabInfo,
  BrowserViewportPreset
} from '../../shared/types'
import { PortalPopover } from './Motion'
import { useI18n } from '../i18n'

const QUICK_LAUNCH_URLS = [
  { label: 'localhost:3000', url: 'http://localhost:3000' },
  { label: 'localhost:5173', url: 'http://localhost:5173' },
  { label: 'localhost:8080', url: 'http://localhost:8080' },
  { label: 'localhost:4173', url: 'http://localhost:4173' }
] as const

const ZOOM_MIN = 0.5
const ZOOM_MAX = 2.0
const ZOOM_STEP = 0.1
const AI_RECENT_WINDOW_MS = 120_000

// URL normalization (protocol resolution, private LAN/local hosts, bare host:port,
// search fallback, and unsafe scheme blocking) is handled centrally in main process
// `browser/manager.ts:normalizeBrowserUrl`. The renderer only trims input before IPC.
function trimNavInput(raw: string): string {
  return raw.trim()
}

function formatIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || '')
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

function getHostLabel(url: string): string {
  if (!url || url === 'about:blank') return ''
  try {
    const parsed = new URL(url)
    return parsed.host || url
  } catch {
    return url
  }
}

function getSecurityKind(url: string): 'https' | 'local' | 'http' {
  if (!url) return 'http'
  try {
    const parsed = new URL(url)
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '0.0.0.0' ||
      parsed.hostname === '::1'
    ) {
      return 'local'
    }
    if (parsed.protocol === 'https:') return 'https'
  } catch {
    // ignore
  }
  return 'http'
}

function formatLogTime(timestamp: number): string {
  const d = new Date(timestamp)
  if (Number.isNaN(d.getTime())) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function boundsEqual(a: BrowserBounds, b: BrowserBounds): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function TabFavicon({ tab }: { tab: BrowserTabInfo }): React.JSX.Element {
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [tab.favicon])

  if (tab.isLoading) {
    return <Loader2 strokeWidth={1.5} className="size-3 shrink-0 animate-spin text-[var(--ink-secondary)]" />
  }
  if (tab.favicon && !imgFailed) {
    return (
      <img
        src={tab.favicon}
        alt=""
        draggable={false}
        onError={() => setImgFailed(true)}
        className="size-3 shrink-0 rounded-[2px] object-contain"
      />
    )
  }
  return <Globe strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
}

export interface BrowserPanelProps {
  state: BrowserStateSnapshot
  visible: boolean
  coveredByOverlay: boolean
  resizing?: boolean
  onStateChange?: (snapshot: BrowserStateSnapshot) => void
}

export function BrowserPanel({
  state,
  visible,
  coveredByOverlay,
  resizing = false,
  onStateChange
}: BrowserPanelProps): React.JSX.Element {
  const { t } = useI18n()

  const activeTab = useMemo(
    () => state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null,
    [state.tabs, state.activeTabId]
  )

  const [addressDraft, setAddressDraft] = useState(activeTab?.url || '')
  const [addressFocused, setAddressFocused] = useState(false)
  const [navError, setNavError] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<BrowserHistorySuggestion[]>([])
  const [suggestionsOpen, setSuggestionsOpen] = useState(false)
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1)

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findState, setFindState] = useState<BrowserFindState | null>(null)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<'console' | 'network'>('console')
  const [consoleLevel, setConsoleLevel] = useState<'all' | 'error' | 'warn' | 'log'>('all')
  const [consoleLogs, setConsoleLogs] = useState<BrowserConsoleEntry[]>([])
  const [networkLogs, setNetworkLogs] = useState<BrowserNetworkEntry[]>([])
  const [logsLoading, setLogsLoading] = useState(false)

  const [now, setNow] = useState(() => Date.now())

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const currentTabRef = useRef<HTMLDivElement | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const addressContainerRef = useRef<HTMLDivElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const lastBoundsRef = useRef<BrowserBounds>(undefined as unknown as BrowserBounds)
  const suggestTimerRef = useRef<number | null>(null)
  const activeTabRef = useRef<BrowserTabInfo | null>(activeTab)
  activeTabRef.current = activeTab

  const applySnapshot = useCallback(
    (next: BrowserStateSnapshot | undefined | null) => {
      if (next && onStateChange) {
        onStateChange(next)
      }
    },
    [onStateChange]
  )

  // Schedule a single expiry tick for session-recent AI tab badges (zero idle polling)
  const nextAiExpiryMs = useMemo(() => {
    const currentNow = Math.max(now, Date.now())
    let earliest = Number.POSITIVE_INFINITY
    for (const tab of state.tabs) {
      if (typeof tab.aiControlledAt === 'number') {
        const expiresAt = tab.aiControlledAt + AI_RECENT_WINDOW_MS
        if (expiresAt > currentNow && expiresAt < earliest) {
          earliest = expiresAt
        }
      }
    }
    return Number.isFinite(earliest) ? earliest : null
  }, [state.tabs, now])

  useEffect(() => {
    if (nextAiExpiryMs === null) return
    const delay = Math.max(0, nextAiExpiryMs - Date.now() + 50)
    const timer = window.setTimeout(() => setNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [nextAiExpiryMs])

  useEffect(() => {
    currentTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab?.id, visible])

  // Keep address draft synced with activeTab URL when user is not editing
  useEffect(() => {
    if (!addressFocused) {
      setAddressDraft(activeTab?.url || '')
    }
  }, [activeTab?.id, activeTab?.url, addressFocused])

  // Clear stale find state and transient navigation error when switching tabs
  useEffect(() => {
    setFindState((prev) => (prev && prev.tabId === activeTab?.id ? prev : null))
    setNavError(null)
  }, [activeTab?.id])

  // Subscribe to find-in-page results
  useEffect(() => {
    if (!window.tboat?.browser?.onFindResult) return
    return window.tboat.browser.onFindResult((result) => {
      if (!activeTabRef.current || result.tabId === activeTabRef.current.id) {
        setFindState(result)
      }
    })
  }, [])

  // History suggestions fetcher
  const loadSuggestions = useCallback((query: string) => {
    if (!window.tboat?.browser?.getHistorySuggestions) return
    if (suggestTimerRef.current) {
      window.clearTimeout(suggestTimerRef.current)
      suggestTimerRef.current = null
    }
    suggestTimerRef.current = window.setTimeout(() => {
      suggestTimerRef.current = null
      void window.tboat.browser
        .getHistorySuggestions(query.trim(), 8)
        .then((items) => {
          setSuggestions(Array.isArray(items) ? items : [])
          setSelectedSuggestionIndex(-1)
        })
        .catch(() => {
          setSuggestions([])
        })
    }, 90)
  }, [])

  useEffect(() => {
    return () => {
      if (suggestTimerRef.current) {
        window.clearTimeout(suggestTimerRef.current)
      }
    }
  }, [])

  // Dismiss suggestions on outside click
  useEffect(() => {
    if (!suggestionsOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (!addressContainerRef.current?.contains(e.target as Node)) {
        setSuggestionsOpen(false)
        setAddressFocused(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [suggestionsOpen])

  // Actions
  const handleCreateTab = useCallback(
    async (url?: string) => {
      if (!window.tboat?.browser) return
      const trimmed = url ? trimNavInput(url) : undefined
      setNavError(null)
      try {
        const next = await window.tboat.browser.createTab({
          url: trimmed || undefined,
          activate: true
        })
        applySnapshot(next)
        if (!trimmed) {
          window.setTimeout(() => {
            addressInputRef.current?.focus()
            addressInputRef.current?.select()
          }, 40)
        }
      } catch (err) {
        setAddressDraft(activeTabRef.current?.url || '')
        const msg = formatIpcError(err)
        if (msg) setNavError(msg)
      }
    },
    [applySnapshot]
  )

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      if (!window.tboat?.browser) return
      try {
        const next = await window.tboat.browser.closeTab(tabId)
        applySnapshot(next)
      } catch {
        // ignore transient close error
      }
    },
    [applySnapshot]
  )

  const handleActivateTab = useCallback(
    async (tabId: string) => {
      if (!window.tboat?.browser) return
      try {
        const next = await window.tboat.browser.activateTab(tabId)
        applySnapshot(next)
      } catch {
        // ignore transient activate error
      }
    },
    [applySnapshot]
  )

  const handleNavigate = useCallback(
    async (rawUrl: string) => {
      if (!window.tboat?.browser) return
      const trimmed = trimNavInput(rawUrl)
      if (!trimmed) return
      setSuggestionsOpen(false)
      setAddressFocused(false)
      addressInputRef.current?.blur()
      setNavError(null)
      setAddressDraft(trimmed)
      try {
        if (!activeTabRef.current) {
          const next = await window.tboat.browser.createTab({ url: trimmed, activate: true })
          applySnapshot(next)
        } else {
          const next = await window.tboat.browser.navigate(trimmed, activeTabRef.current.id)
          applySnapshot(next)
        }
      } catch (err) {
        setAddressDraft(activeTabRef.current?.url || '')
        const msg = formatIpcError(err)
        if (msg) setNavError(msg)
      }
    },
    [applySnapshot]
  )

  const handleGoBack = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    try {
      const next = await window.tboat.browser.goBack(activeTabRef.current.id)
      applySnapshot(next)
    } catch {
      // ignore
    }
  }, [applySnapshot])

  const handleGoForward = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    try {
      const next = await window.tboat.browser.goForward(activeTabRef.current.id)
      applySnapshot(next)
    } catch {
      // ignore
    }
  }, [applySnapshot])

  const handleReload = useCallback(
    async (ignoreCache = false) => {
      if (!window.tboat?.browser || !activeTabRef.current) return
      setNavError(null)
      try {
        const next = await window.tboat.browser.reload({
          tabId: activeTabRef.current.id,
          ignoreCache
        })
        applySnapshot(next)
      } catch {
        // ignore
      }
    },
    [applySnapshot]
  )

  const handleReloadOrStop = useCallback(
    async (ignoreCache = false) => {
      if (!window.tboat?.browser || !activeTabRef.current) return
      if (activeTabRef.current.isLoading && !ignoreCache) {
        try {
          const next = await window.tboat.browser.stop(activeTabRef.current.id)
          applySnapshot(next)
        } catch {
          // ignore
        }
      } else {
        await handleReload(ignoreCache)
      }
    },
    [applySnapshot, handleReload]
  )

  const handleSetViewport = useCallback(
    async (preset: BrowserViewportPreset) => {
      if (!window.tboat?.browser || !activeTabRef.current) return
      try {
        const next = await window.tboat.browser.setViewport(preset, activeTabRef.current.id)
        applySnapshot(next)
      } catch {
        // ignore
      }
    },
    [applySnapshot]
  )

  const handleSetZoom = useCallback(
    async (nextFactor: number) => {
      if (!window.tboat?.browser || !activeTabRef.current) return
      const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(nextFactor * 100) / 100))
      try {
        const next = await window.tboat.browser.setZoom(clamped, activeTabRef.current.id)
        applySnapshot(next)
      } catch {
        // ignore
      }
    },
    [applySnapshot]
  )

  const handleToggleGrabMode = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    try {
      const next = await window.tboat.browser.setGrabMode(
        !state.grabModeActive,
        activeTabRef.current.id
      )
      applySnapshot(next)
    } catch {
      // ignore
    }
  }, [state.grabModeActive, applySnapshot])

  const handleToggleDevTools = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    try {
      const next = await window.tboat.browser.toggleDevTools(activeTabRef.current.id)
      applySnapshot(next)
    } catch {
      // ignore
    }
  }, [applySnapshot])

  const handleOpenExternal = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    try {
      await window.tboat.browser.openExternal(activeTabRef.current.id)
    } catch {
      // ignore
    }
  }, [])

  // Find in page controls
  const openFindBar = useCallback(() => {
    setFindOpen(true)
    window.setTimeout(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    }, 20)
  }, [])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    setFindQuery('')
    setFindState(null)
    if (window.tboat?.browser && activeTabRef.current) {
      void window.tboat.browser.stopFindInPage({
        tabId: activeTabRef.current.id,
        action: 'clearSelection'
      })
    }
  }, [])

  const runFind = useCallback((query: string, forward = true, findNext = false) => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    if (!query) {
      setFindState(null)
      void window.tboat.browser.stopFindInPage({
        tabId: activeTabRef.current.id,
        action: 'clearSelection'
      })
      return
    }
    void window.tboat.browser.findInPage(query, {
      tabId: activeTabRef.current.id,
      forward,
      findNext
    })
  }, [])

  // Browser keyboard shortcuts forwarded from main process
  useEffect(() => {
    if (!visible || !window.tboat?.browser?.onShortcut) return
    return window.tboat.browser.onShortcut((action) => {
      switch (action) {
        case 'focus-address-bar':
          addressInputRef.current?.focus()
          addressInputRef.current?.select()
          break
        case 'find':
          openFindBar()
          break
        case 'reload':
          void handleReload(false)
          break
        case 'hard-reload':
          void handleReload(true)
          break
        case 'back':
          void handleGoBack()
          break
        case 'forward':
          void handleGoForward()
          break
        case 'new-tab':
          void handleCreateTab()
          break
        case 'close-tab':
          if (activeTabRef.current) {
            void handleCloseTab(activeTabRef.current.id)
          }
          break
        default:
          break
      }
    })
  }, [
    visible,
    openFindBar,
    handleReload,
    handleGoBack,
    handleGoForward,
    handleCreateTab,
    handleCloseTab
  ])

  // Console / Network drawer data loading & auto-refresh
  const fetchDrawerLogs = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) {
      setConsoleLogs([])
      setNetworkLogs([])
      return
    }
    const tabId = activeTabRef.current.id
    try {
      if (drawerTab === 'console') {
        const logs = await window.tboat.browser.getConsoleLogs({
          tabId,
          limit: 200,
          level: consoleLevel === 'all' ? undefined : consoleLevel
        })
        setConsoleLogs(Array.isArray(logs) ? logs : [])
      } else {
        const logs = await window.tboat.browser.getNetworkLogs({
          tabId,
          limit: 200
        })
        setNetworkLogs(Array.isArray(logs) ? logs : [])
      }
    } catch {
      // ignore transient errors
    }
  }, [drawerTab, consoleLevel])

  useEffect(() => {
    if (!drawerOpen || !visible || !activeTab?.id) return
    let active = true
    setLogsLoading(true)
    void fetchDrawerLogs().finally(() => {
      if (active) setLogsLoading(false)
    })
    const interval = window.setInterval(() => {
      void fetchDrawerLogs()
    }, 1500)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [drawerOpen, visible, activeTab?.id, fetchDrawerLogs])

  const handleClearLogs = useCallback(async () => {
    if (!window.tboat?.browser || !activeTabRef.current) return
    const tabId = activeTabRef.current.id
    if (drawerTab === 'console') {
      await window.tboat.browser.clearConsoleLogs(tabId)
      setConsoleLogs([])
    } else {
      await window.tboat.browser.clearNetworkLogs(tabId)
      setNetworkLogs([])
    }
  }, [drawerTab])

  // ─── CRITICAL: Native WebContentsView Bounds & Overlay Z-Index Guard ───
  const hasActiveTab = Boolean(activeTab)
  const localOverlayBlocking = suggestionsOpen && suggestions.length > 0
  const nativeShouldBeVisible =
    visible && hasActiveTab && !coveredByOverlay && !localOverlayBlocking && !resizing

  const pushBounds = useCallback((bounds: BrowserBounds) => {
    if (!window.tboat?.browser?.setBounds) return
    if (boundsEqual(lastBoundsRef.current, bounds)) return
    lastBoundsRef.current = bounds
    void window.tboat.browser.setBounds(bounds)
  }, [])

  const measureAndSyncBounds = useCallback(() => {
    if (!nativeShouldBeVisible) {
      pushBounds(null)
      return
    }
    const el = viewportRef.current
    if (!el) {
      pushBounds(null)
      return
    }
    const rect = el.getBoundingClientRect()
    const width = Math.round(rect.width)
    const height = Math.round(rect.height)
    if (width <= 2 || height <= 2) {
      pushBounds(null)
      return
    }
    pushBounds({
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width,
      height
    })
  }, [nativeShouldBeVisible, pushBounds])

  useEffect(() => {
    if (!nativeShouldBeVisible) {
      pushBounds(null)
      return
    }

    measureAndSyncBounds()
    const raf1 = window.requestAnimationFrame(measureAndSyncBounds)
    const settleTimer = window.setTimeout(measureAndSyncBounds, 180)

    const el = viewportRef.current
    let ro: ResizeObserver | null = null
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => measureAndSyncBounds())
      ro.observe(el)
    }

    window.addEventListener('resize', measureAndSyncBounds)
    window.addEventListener('scroll', measureAndSyncBounds, true)

    return () => {
      window.cancelAnimationFrame(raf1)
      window.clearTimeout(settleTimer)
      ro?.disconnect()
      window.removeEventListener('resize', measureAndSyncBounds)
      window.removeEventListener('scroll', measureAndSyncBounds, true)
    }
  }, [
    nativeShouldBeVisible,
    measureAndSyncBounds,
    pushBounds,
    activeTab?.id,
    activeTab?.lastError,
    navError,
    findOpen,
    drawerOpen,
    Boolean(state.aiActivity),
    state.grabModeActive
  ])

  // Always detach native view when BrowserPanel unmounts
  useEffect(() => {
    return () => {
      if (lastBoundsRef.current !== null && window.tboat?.browser?.setBounds) {
        lastBoundsRef.current = null
        void window.tboat.browser.setBounds(null)
      }
    }
  }, [])

  const securityKind = getSecurityKind(activeTab?.url || '')
  const zoomPercent = Math.round((activeTab?.zoomFactor ?? 1) * 100)
  const activePreset: BrowserViewportPreset = activeTab?.viewportPreset ?? 'responsive'
  const consoleErrorCount = activeTab?.consoleErrorCount ?? 0

  const viewportOptions: Array<{
    preset: BrowserViewportPreset
    icon: React.ComponentType<{ className?: string; strokeWidth?: number }>
    label: string
  }> = [
    { preset: 'responsive', icon: Maximize2, label: t('browser.viewport.responsive') },
    { preset: 'desktop', icon: Monitor, label: t('browser.viewport.desktop') },
    { preset: 'tablet', icon: Tablet, label: t('browser.viewport.tablet') },
    { preset: 'mobile', icon: Smartphone, label: t('browser.viewport.mobile') }
  ]

  const addressBar = (
    <div ref={addressContainerRef} className={hasActiveTab ? 'relative min-w-0 flex-1' : 'relative w-full'}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (
            suggestionsOpen &&
            selectedSuggestionIndex >= 0 &&
            selectedSuggestionIndex < suggestions.length
          ) {
            void handleNavigate(suggestions[selectedSuggestionIndex].url)
          } else {
            void handleNavigate(addressDraft)
          }
        }}
        className={hasActiveTab
          ? 'inspector-input'
          : 'studio-control flex h-11 items-center gap-2 rounded-xl pr-1.5 pl-3 text-[var(--ink-muted)]'}
      >
        {!hasActiveTab ? (
          <Search strokeWidth={1.5} className="size-4 shrink-0" />
        ) : securityKind === 'https' ? (
          <Lock strokeWidth={1.5} className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : securityKind === 'local' ? (
          <Laptop strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
        ) : (
          <Globe strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
        )}
        <input
          ref={addressInputRef}
          type="text"
          value={addressDraft}
          aria-label={t('browser.address.placeholder')}
          placeholder={t('browser.address.placeholder')}
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => {
            setAddressFocused(true)
            e.currentTarget.select()
            setSuggestionsOpen(true)
            loadSuggestions(e.currentTarget.value)
          }}
          onChange={(e) => {
            const next = e.target.value
            setAddressDraft(next)
            setSuggestionsOpen(true)
            loadSuggestions(next)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setSuggestionsOpen(false)
              setAddressFocused(false)
              setAddressDraft(activeTab?.url || '')
              e.currentTarget.blur()
            } else if (e.key === 'ArrowDown' && suggestionsOpen && suggestions.length > 0) {
              e.preventDefault()
              setSelectedSuggestionIndex((prev) =>
                prev < suggestions.length - 1 ? prev + 1 : 0
              )
            } else if (e.key === 'ArrowUp' && suggestionsOpen && suggestions.length > 0) {
              e.preventDefault()
              setSelectedSuggestionIndex((prev) =>
                prev > 0 ? prev - 1 : suggestions.length - 1
              )
            }
          }}
          className={`min-w-0 flex-1 bg-transparent text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] select-text ${hasActiveTab ? 'text-caption' : 'text-body-sm'}`}
        />
        {!hasActiveTab && (
          <button type="submit" disabled={!addressDraft.trim()} title={t('browser.empty.openBtn')} aria-label={t('browser.empty.openBtn')}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] transition-colors enabled:hover:bg-[var(--accent-hover)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-muted)]">
            <ArrowRight strokeWidth={1.75} className="size-4" />
          </button>
        )}
      </form>

      {/* Suggestions Dropdown (portaled opaque surface; hides native WebContentsView while visible) */}
      <PortalPopover
        open={suggestionsOpen && suggestions.length > 0}
        onClose={() => setSuggestionsOpen(false)}
        anchorRef={addressContainerRef}
        side="bottom"
        align="stretch"
        sideOffset={4}
        className="max-h-[240px] overflow-y-auto rounded-lg p-1"
      >
        {suggestions.map((item, idx) => {
          const selected = idx === selectedSuggestionIndex
          return (
            <button
              key={item.url}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault()
                void handleNavigate(item.url)
              }}
              onMouseEnter={() => setSelectedSuggestionIndex(idx)}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-100 ${
                selected
                  ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                  : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <Globe strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-caption font-medium text-[var(--ink-primary)]">
                  {item.title || getHostLabel(item.url)}
                </div>
                <div className="truncate font-mono text-micro text-[var(--ink-muted)]">
                  {item.url}
                </div>
              </div>
            </button>
          )
        })}
      </PortalPopover>
    </div>
  )

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden select-none">
      <div className="inspector-header titlebar-drag">
        {hasActiveTab ? (
          <div role="tablist" aria-label={t('inspector.header.browser')} className="titlebar-no-drag no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto px-0.5 py-0.5">
            {state.tabs.map((tab) => {
              const isActive = tab.id === activeTab?.id
              const currentNow = Math.max(now, Date.now())
              const isAiLive = Boolean(state.aiActivity?.active && state.aiActivity.tabId === tab.id)
              const isAiRecent = !isAiLive && Boolean(
                (state.aiActivity && state.aiActivity.tabId === tab.id) ||
                (typeof tab.aiControlledAt === 'number' && currentNow - tab.aiControlledAt < AI_RECENT_WINDOW_MS)
              )
              const tabTitle = tab.title || getHostLabel(tab.url) || t('browser.tab.untitled')
              return (
                <div key={tab.id} ref={isActive ? currentTabRef : undefined} data-active={isActive}
                  className={`inspector-tab min-w-24 max-w-52 gap-1 pr-1 ${
                    isAiLive
                      ? 'ring-1 ring-emerald-500/50 bg-emerald-500/[0.08]'
                      : isAiRecent
                        ? 'ring-1 ring-emerald-500/25'
                        : ''
                  }`}>
                  <button type="button" role="tab" aria-selected={isActive} title={tab.url || tabTitle}
                    onClick={() => void handleActivateTab(tab.id)}
                    className="flex h-full min-w-0 flex-1 items-center gap-1.5">
                    <TabFavicon tab={tab} />
                    <span className="truncate">{tabTitle}</span>
                    {(isAiLive || isAiRecent) && (
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded px-1 py-[1px] text-[10px] leading-tight font-semibold tracking-wide bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 ${
                          isAiLive ? '' : 'opacity-85'
                        }`}
                        title={isAiLive ? t('browser.tab.aiLive') : t('browser.tab.aiControlled')}
                      >
                        {isAiLive && (
                          <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500 motion-reduce:animate-none" />
                        )}
                        <span>AI</span>
                      </span>
                    )}
                    {tab.consoleErrorCount > 0 && (
                      <span className="shrink-0 text-micro tabular-nums text-rose-700 dark:text-rose-400"
                        title={t('browser.tab.consoleErrors', { count: tab.consoleErrorCount })}>
                        {tab.consoleErrorCount > 99 ? '99+' : tab.consoleErrorCount}
                      </span>
                    )}
                  </button>
                  <button type="button" onClick={() => void handleCloseTab(tab.id)}
                    aria-label={t('browser.tab.close')} title={t('browser.tab.close')}
                    className="inspector-tab-close studio-action studio-action-icon size-4">
                    <X strokeWidth={1.5} className="size-3" />
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Globe strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            <span className="truncate text-body-sm font-medium text-[var(--ink-primary)]">{t('inspector.header.browser')}</span>
          </div>
        )}
        <button type="button" onClick={() => void handleCreateTab()}
          title={t('browser.tab.new')} aria-label={t('browser.tab.new')}
          className="titlebar-no-drag studio-action studio-action-icon">
          <Plus strokeWidth={1.5} className="size-4" />
        </button>
      </div>

      {activeTab && (
        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-hairline)] px-2 py-2">
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={!activeTab.canGoBack}
              onClick={() => void handleGoBack()}
              title={t('browser.nav.back')}
              aria-label={t('browser.nav.back')}
              className="studio-action studio-action-icon"
            >
              <ArrowLeft strokeWidth={1.5} className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={!activeTab.canGoForward}
              onClick={() => void handleGoForward()}
              title={t('browser.nav.forward')}
              aria-label={t('browser.nav.forward')}
              className="studio-action studio-action-icon"
            >
              <ArrowRight strokeWidth={1.5} className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => void handleReloadOrStop(e.shiftKey)}
              title={activeTab.isLoading ? t('browser.nav.stop') : t('browser.nav.reload')}
              aria-label={activeTab.isLoading ? t('browser.nav.stop') : t('browser.nav.reload')}
              className="studio-action studio-action-icon"
            >
              {activeTab.isLoading ? (
                <X strokeWidth={1.5} className="size-3.5" />
              ) : (
                <RotateCw strokeWidth={1.5} className="size-3.5" />
              )}
            </button>
          </div>

          {/* Address Bar + Inline History Suggestions */}
          {addressBar}

          {/* Element Grab & Open External */}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => void handleToggleGrabMode()}
              aria-pressed={state.grabModeActive}
              title={
                state.grabModeActive
                  ? t('browser.action.grabActiveTooltip')
                  : t('browser.action.grabTooltip')
              }
              className="studio-action studio-action-icon"
            >
              <Crosshair strokeWidth={1.5} className="size-3.5" />
            </button>

            <button
              type="button"
              disabled={!activeTab.url || activeTab.url === 'about:blank'}
              onClick={() => void handleOpenExternal()}
              title={t('browser.action.openExternal')}
              aria-label={t('browser.action.openExternal')}
              className="studio-action studio-action-icon"
            >
              <ExternalLink strokeWidth={1.5} className="size-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Live AI Control Banner (stays mounted across post-action cooldown to avoid WebContentsView bounds flicker) */}
      {state.aiActivity && (
        <div
          className={`flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] bg-emerald-500/[0.06] px-3 py-1.5 text-caption text-[var(--ink-secondary)] transition-opacity duration-150 ${
            state.aiActivity.active ? 'opacity-100' : 'opacity-70'
          }`}
        >
          <span
            className={`size-1.5 shrink-0 rounded-full bg-emerald-500 ${
              state.aiActivity.active ? 'animate-pulse motion-reduce:animate-none' : ''
            }`}
          />
          <span className="truncate font-medium text-emerald-700 dark:text-emerald-300">
            {t('browser.aiBanner.active', { action: state.aiActivity.action })}
          </span>
          {state.aiActivity.detail && (
            <span className="min-w-0 flex-1 truncate text-micro text-[var(--ink-muted)]" title={state.aiActivity.detail}>
              · {state.aiActivity.detail}
            </span>
          )}
        </div>
      )}

      {/* Element Grab Active Strip */}
      {state.grabModeActive && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-micro text-[var(--ink-secondary)]">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Crosshair strokeWidth={1.5} className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="truncate">{t('browser.grab.activeHint')}</span>
          </span>
          <button
            type="button"
            onClick={() => void handleToggleGrabMode()}
            className="shrink-0 rounded px-1.5 py-0.5 text-micro font-medium text-[var(--ink-primary)] transition-colors duration-100 hover:bg-[var(--bg-hover)]"
          >
            {t('browser.grab.cancel')}
          </button>
        </div>
      )}

      {/* Collapsible Find in Page Bar */}
      {activeTab && findOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1.5">
          <Search strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            placeholder={t('browser.find.placeholder')}
            onChange={(e) => {
              const val = e.target.value
              setFindQuery(val)
              runFind(val, true, false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                runFind(findQuery, !e.shiftKey, true)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                closeFindBar()
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none select-text"
          />
          {findQuery && (
            <span className="shrink-0 font-mono text-micro tabular-nums text-[var(--ink-muted)]">
              {findState ? `${findState.activeMatchOrdinal} / ${findState.matches}` : '0 / 0'}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={!findQuery}
              onClick={() => runFind(findQuery, false, true)}
              title={t('browser.find.previous')}
              aria-label={t('browser.find.previous')}
              className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-35"
            >
              <ChevronUp strokeWidth={1.5} className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={!findQuery}
              onClick={() => runFind(findQuery, true, true)}
              title={t('browser.find.next')}
              aria-label={t('browser.find.next')}
              className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-35"
            >
              <ChevronDown strokeWidth={1.5} className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={closeFindBar}
              title={t('common.close')}
              aria-label={t('common.close')}
              className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X strokeWidth={1.5} className="size-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Last Navigation Error Banner */}
      {(navError || activeTab?.lastError) && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-micro text-rose-600 dark:text-rose-400">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertCircle strokeWidth={1.5} className="size-3 shrink-0" />
            <span className="truncate" title={navError || activeTab?.lastError || undefined}>
              {navError || activeTab?.lastError}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {activeTab?.lastError && !navError && (
              <button
                type="button"
                onClick={() => void handleReload(false)}
                className="shrink-0 rounded px-1.5 py-0.5 text-micro font-medium hover:bg-rose-500/15"
              >
                {t('browser.nav.retry')}
              </button>
            )}
            {navError && (
              <button
                type="button"
                onClick={() => setNavError(null)}
                aria-label={t('common.close')}
                className="flex size-5 items-center justify-center rounded hover:bg-rose-500/15"
              >
                <X strokeWidth={1.5} className="size-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Native WebContentsView Viewport Slot */}
      <div
        ref={viewportRef}
        className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${hasActiveTab ? 'bg-[var(--bg-canvas)]' : ''}`}
      >
        {!hasActiveTab ? (
          <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-5">
            <div className="my-auto w-full max-w-[360px]">
              {addressBar}
              <div className="mx-auto mt-4 grid max-w-72 grid-cols-2 gap-x-2 gap-y-1">
                {QUICK_LAUNCH_URLS.map((preset) => (
                  <button key={preset.url} type="button" onClick={() => void handleCreateTab(preset.url)}
                    className="studio-action h-8 min-w-0">
                    <Laptop strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                    <span className="truncate">{preset.label}</span>
                  </button>
                ))}
              </div>
            </div>
            {state.controlServerUrl && (
              <span className="studio-meta mt-4 justify-center" title={t('browser.empty.mcpNote')}>
                <span className="size-1.5 rounded-full bg-emerald-500" />
                {t('browser.empty.mcpReady')}
              </span>
            )}
          </div>
        ) : !nativeShouldBeVisible ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 bg-[var(--bg-recessed)] px-4 text-center text-micro text-[var(--ink-muted)]">
            <Globe strokeWidth={1.5} className="size-4 opacity-50" />
            <span className="max-w-[260px] truncate font-mono">
              {getHostLabel(activeTab?.url || '') || activeTab?.title || t('browser.tab.untitled')}
            </span>
          </div>
        ) : null}
        </div>

      {/* Collapsible Console / Network Drawer (Flex Sibling — Never Overlaps Native View) */}
      {drawerOpen && activeTab && (
        <div className="flex h-[216px] max-h-[45%] shrink-0 flex-col border-t border-[var(--border-hairline)] select-text">
          {/* Drawer Header */}
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--border-hairline)] px-2 py-1.5 whitespace-nowrap select-none">
            <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
              <button
                type="button"
                onClick={() => setDrawerTab('console')}
                aria-pressed={drawerTab === 'console'}
                className="studio-action h-6"
              >
                <span>{t('browser.drawer.console')}</span>
                {consoleErrorCount > 0 && (
                  <span className="font-mono text-micro tabular-nums text-rose-600 dark:text-rose-400">
                    {consoleErrorCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab('network')}
                aria-pressed={drawerTab === 'network'}
                className="studio-action h-6"
              >
                <span>{t('browser.drawer.network')}</span>
                {networkLogs.length > 0 && (
                  <span className="font-mono text-micro tabular-nums text-[var(--ink-muted)]">
                    {networkLogs.length}
                  </span>
                )}
              </button>
            </div>

            {drawerTab === 'console' && (
              <div className="no-scrollbar order-last flex min-w-0 basis-full items-center gap-0.5 overflow-x-auto @min-[470px]:order-none @min-[470px]:ml-2 @min-[470px]:basis-auto">
                {(['all', 'error', 'warn', 'log'] as const).map((lvl) => (
                  <button key={lvl} type="button" onClick={() => setConsoleLevel(lvl)}
                    aria-pressed={consoleLevel === lvl} className="studio-action studio-action-sm shrink-0">
                    {t(`browser.drawer.level.${lvl}`)}
                  </button>
                ))}
              </div>
            )}

            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => void fetchDrawerLogs()}
                title={t('browser.drawer.refresh')}
                aria-label={t('browser.drawer.refresh')}
                className="studio-action studio-action-icon size-6"
              >
                <RefreshCw strokeWidth={1.5} className={`size-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => void handleClearLogs()}
                title={t('browser.drawer.clear')}
                aria-label={t('browser.drawer.clear')}
                className="studio-action studio-action-icon size-6"
              >
                <Trash2 strokeWidth={1.5} className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                title={t('common.close')}
                aria-label={t('common.close')}
                className="studio-action studio-action-icon size-6"
              >
                <X strokeWidth={1.5} className="size-3.5" />
              </button>
            </div>
          </div>

          {/* Drawer Content */}
          <div className="min-h-0 flex-1 overflow-y-auto font-mono text-micro">
            {drawerTab === 'console' ? (
              consoleLogs.length === 0 ? (
                <div className="flex h-full items-center justify-center font-sans text-micro text-[var(--ink-muted)]">
                  {t('browser.drawer.consoleEmpty')}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)]">
                  {consoleLogs.map((entry) => {
                    const isError = entry.level === 'error'
                    const isWarn = entry.level === 'warn'
                    return (
                      <div
                        key={entry.id}
                        className={`flex flex-wrap items-start gap-x-2 gap-y-0.5 px-2.5 py-1.5 leading-snug ${
                          isError
                            ? 'text-rose-700 dark:text-rose-400'
                            : isWarn
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-[var(--ink-secondary)]'
                        }`}
                      >
                        <span
                          className={`mt-1 size-1.5 shrink-0 rounded-full ${
                            isError
                              ? 'bg-rose-500'
                              : isWarn
                                ? 'bg-amber-500'
                                : 'bg-[var(--ink-muted)]/60'
                          }`}
                        />
                        <span className="shrink-0 tabular-nums text-[var(--ink-muted)]">
                          {formatLogTime(entry.timestamp)}
                        </span>
                        <span className="order-last min-w-0 basis-full break-words whitespace-pre-wrap @min-[470px]:order-none @min-[470px]:flex-1">
                          {entry.message}
                        </span>
                        {entry.source && (
                          <span
                            className="ml-auto max-w-[45%] truncate text-[var(--ink-muted)] @min-[470px]:max-w-[130px]"
                            title={`${entry.source}${entry.line ? `:${entry.line}` : ''}`}
                          >
                            {entry.source.split('/').pop()}
                            {entry.line ? `:${entry.line}` : ''}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            ) : networkLogs.length === 0 ? (
              <div className="flex h-full items-center justify-center font-sans text-micro text-[var(--ink-muted)]">
                {t('browser.drawer.networkEmpty')}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)]">
                {networkLogs.map((req) => {
                  const status = req.status
                  const statusTone = req.error || (status != null && status >= 500)
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    : status != null && status >= 400
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                      : status != null && status >= 200 && status < 300
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                        : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                  return (
                    <div
                      key={req.id}
                      className="flex items-center gap-2 px-2.5 py-1 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                    >
                      <span className="w-10 shrink-0 font-medium text-[var(--ink-primary)]">
                        {req.method}
                      </span>
                      <span
                        className={`w-10 shrink-0 rounded-[4px] px-1 py-px text-center text-micro font-medium tabular-nums ${statusTone}`}
                      >
                        {req.error ? 'ERR' : status ?? '…'}
                      </span>
                      <span className="min-w-0 flex-1 truncate" title={req.url}>
                        {req.url}
                      </span>
                      {req.durationMs != null && (
                        <span className="shrink-0 text-micro tabular-nums text-[var(--ink-muted)]">
                          {Math.round(req.durationMs)}ms
                        </span>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-[var(--border-hairline)] px-2 py-1.5">
          <div className="flex items-center gap-1.5">
            <div role="group" aria-label={t('browser.viewport.ariaLabel')} className="flex items-center">
              {viewportOptions.map(({ preset, icon: Icon, label }) => (
                <button key={preset} type="button" aria-pressed={activePreset === preset} title={label} aria-label={label}
                  onClick={() => void handleSetViewport(preset)} className="studio-action studio-action-icon size-6">
                  <Icon strokeWidth={1.5} className="size-3.5" />
                </button>
              ))}
            </div>
            <div className="h-3 w-px bg-[var(--border-control)]" />
            <div className="flex items-center">
              <button type="button" disabled={(activeTab.zoomFactor ?? 1) <= ZOOM_MIN}
                onClick={() => void handleSetZoom((activeTab.zoomFactor ?? 1) - ZOOM_STEP)}
                title={t('browser.zoom.out')} aria-label={t('browser.zoom.out')} className="studio-action studio-action-icon size-6">
                <ZoomOut strokeWidth={1.5} className="size-3.5" />
              </button>
              <button type="button" onClick={() => void handleSetZoom(1)} title={t('browser.zoom.reset')}
                className="studio-action studio-action-sm min-w-10 px-1 tabular-nums">
                {zoomPercent}%
              </button>
              <button type="button" disabled={(activeTab.zoomFactor ?? 1) >= ZOOM_MAX}
                onClick={() => void handleSetZoom((activeTab.zoomFactor ?? 1) + ZOOM_STEP)}
                title={t('browser.zoom.in')} aria-label={t('browser.zoom.in')} className="studio-action studio-action-icon size-6">
                <ZoomIn strokeWidth={1.5} className="size-3.5" />
              </button>
            </div>
          </div>
          <div className="ml-auto flex items-center gap-0.5">
            <button type="button" aria-pressed={findOpen} onClick={() => (findOpen ? closeFindBar() : openFindBar())}
              title={t('browser.action.find')} aria-label={t('browser.action.find')} className="studio-action studio-action-icon size-6">
              <Search strokeWidth={1.5} className="size-3.5" />
            </button>
            <button type="button" aria-pressed={drawerOpen} onClick={() => setDrawerOpen((prev) => !prev)}
              title={t('browser.action.toggleConsole')} aria-label={t('browser.action.toggleConsole')}
              className="studio-action studio-action-sm gap-1 px-1.5 text-[var(--ink-muted)]">
              <TerminalIcon strokeWidth={1.5} className="size-3.5" />
              {consoleErrorCount > 0 && (
                <span className="tabular-nums text-rose-700 dark:text-rose-400">
                  {consoleErrorCount > 99 ? '99+' : consoleErrorCount}
                </span>
              )}
            </button>
            <button type="button" aria-pressed={Boolean(activeTab.devToolsOpen)} onClick={() => void handleToggleDevTools()}
              title={t('browser.action.devTools')} aria-label={t('browser.action.devTools')} className="studio-action studio-action-icon size-6">
              <Code2 strokeWidth={1.5} className="size-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
