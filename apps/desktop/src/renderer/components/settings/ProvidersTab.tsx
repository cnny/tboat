import { agentName, isCustomAgentKind, type CustomAgentKind } from '@tboat/protocol'
import { agentRecord, hasManagedAccounts } from '../../../shared/agents'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  HelpCircle,
  LogIn,
  LogOut,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type {
  AgentAccountsState,
  AgentKind,
  AgentProvider,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  CodexUpdateState,
  ProviderActionKind,
  QuotaDisplayMode,
  QuotaSummaryState,
  UpdateAppSettingsPatch
} from '../../../shared/types'
import { type DesktopTranslationKey, t as translate, useI18n } from '../../i18n'
import { getTerminalThemePreset, resolveTerminalFontFamily } from '../../lib/studioPresets'
import { copyText } from '../../lib/utils'
import { StudioGroupCard, StudioSegmented, StudioSettingRow, StudioSwitch } from '../StudioControls'
import { useToast } from '../Toast'
import { ProviderAccountsManager } from '../AccountSwitcherSection'
import { EngineIcon } from '../BrandMark'
import { hasQuotaDetails, ProviderQuotaCard } from '../QuotaPopover'
import { CustomAcpForm } from './CustomAcpForm'

interface ActiveTerminalAction {
  agentType: AgentKind
  action: ProviderActionKind
  installOptionId?: string
  runSeq: number
}

function ProviderActionTerminal({
  provider,
  action,
  installOptionId,
  runSeq,
  settings,
  onFinished,
  onRetry,
  onClose
}: {
  provider: AiProviderStatus
  action: ProviderActionKind
  installOptionId?: string
  runSeq: number
  settings: AppSettings
  onFinished: (agentType: AgentKind, autoClose?: boolean) => Promise<void>
  onRetry: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const ptyIdRef = useRef<string | null>(null)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  const defaultTitle = t('settings.providers.terminal.titleInstall', { name: provider.name })

  const [status, setStatus] = useState<'starting' | 'running' | 'success' | 'error'>('starting')
  const [serverTitle, setServerTitle] = useState<string | null>(null)
  const title = serverTitle || defaultTitle
  const [commandText, setCommandText] = useState<string>('')
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [completing, setCompleting] = useState(false)

  const themePreset = useMemo(
    () => getTerminalThemePreset(settings.terminalTheme),
    [settings.terminalTheme]
  )
  const termFontFamily = useMemo(
    () => resolveTerminalFontFamily(settings.terminalFontFamily),
    [settings.terminalFontFamily]
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el || !window.tboat?.providers || !window.tboat?.terminal) return

    let disposed = false
    setStatus('starting')
    setServerTitle(null)
    setExitCode(null)
    setErrorMsg(null)

    const term = new XTerm({
      fontSize: Math.min(13, Math.max(11, settings.terminalFontSize || 12)),
      lineHeight: 1.4,
      fontFamily: termFontFamily,
      cursorStyle: settings.terminalCursorStyle || 'block',
      cursorBlink: true,
      theme: themePreset.xterm,
      scrollback: 2000,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(el)
    termRef.current = term
    fitRef.current = fitAddon

    requestAnimationFrame(() => {
      try {
        fitAddon.fit()
        term.focus()
      } catch {
        // ignore
      }
    })

    const unsubData = window.tboat.terminal.onData((ev) => {
      if (ev.ptyId !== ptyIdRef.current) return
      term.write(ev.data)
    })

    const unsubExit = window.tboat.terminal.onExit((ev) => {
      if (ev.ptyId !== ptyIdRef.current) return
      ptyIdRef.current = null
      const code = ev.exitCode ?? 0
      setExitCode(code)
      if (code === 0) {
        setStatus('success')
        term.writeln(
          `\r\n\x1b[32m[${translate('settings.providers.terminal.completedRechecking')}]\x1b[0m`
        )
        void onFinishedRef.current(provider.id)
      } else {
        setStatus('error')
        term.writeln(
          `\r\n\x1b[31m[${translate('settings.providers.terminal.exitedWithCode', { code })}]\x1b[0m`
        )
      }
    })

    const inputDisp = term.onData((data) => {
      if (ptyIdRef.current) {
        void window.tboat.terminal.write(ptyIdRef.current, data)
      }
    })

    const observer = new ResizeObserver(() => {
      if (!fitRef.current || !termRef.current) return
      try {
        fitRef.current.fit()
        if (ptyIdRef.current) {
          void window.tboat.terminal.resize(
            ptyIdRef.current,
            termRef.current.cols,
            termRef.current.rows
          )
        }
      } catch {
        // ignore
      }
    })
    observer.observe(el)

    void window.tboat.providers
      .runAction({
        agentType: provider.id,
        action,
        installOptionId,
        cols: term.cols || 92,
        rows: term.rows || 14
      })
      .then((res) => {
        if (disposed) {
          if (res.ok && res.ptyId) void window.tboat.terminal.kill(res.ptyId)
          return
        }
        if (res.title) setServerTitle(res.title)
        setCommandText(res.command || '')
        if (!res.ok || !res.ptyId) {
          setStatus('error')
          setErrorMsg(res.error || translate('settings.providers.terminal.startError'))
          return
        }
        ptyIdRef.current = res.ptyId
        setStatus('running')
        term.writeln(`\x1b[90m$ ${res.command}\x1b[0m\r\n`)
        try {
          fitAddon.fit()
          void window.tboat.terminal.resize(res.ptyId, term.cols, term.rows)
          term.focus()
        } catch {
          // ignore
        }
      })
      .catch((err) => {
        if (disposed) return
        setStatus('error')
        setErrorMsg(
          err instanceof Error ? err.message : translate('settings.providers.terminal.execError')
        )
      })

    return () => {
      disposed = true
      observer.disconnect()
      inputDisp.dispose()
      unsubData()
      unsubExit()
      const pid = ptyIdRef.current
      ptyIdRef.current = null
      if (pid) void window.tboat.terminal.kill(pid)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id, action, installOptionId, runSeq])

  const handleStop = () => {
    const pid = ptyIdRef.current
    if (pid) {
      void window.tboat.terminal.kill(pid)
    }
  }

  const handleFinishAndRecheck = async () => {
    setCompleting(true)
    try {
      const pid = ptyIdRef.current
      ptyIdRef.current = null
      if (pid) {
        await window.tboat.terminal.kill(pid).catch(() => undefined)
      }
      await onFinished(provider.id, true)
    } finally {
      setCompleting(false)
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-recessed)]">
      {/* Terminal Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`size-2 shrink-0 rounded-full ${
              status === 'running' || status === 'starting'
                ? 'animate-pulse bg-[var(--accent)]'
                : status === 'success'
                  ? 'bg-emerald-500'
                  : 'bg-rose-500'
            }`}
          />
          <TerminalIcon strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="truncate text-caption font-semibold text-[var(--ink-primary)]">
            {title}
          </span>
          {commandText && (
            <code className="hidden max-w-[260px] truncate font-mono text-micro text-[var(--ink-muted)] sm:inline-block">
              {commandText}
            </code>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {status === 'running' && (
            <button
              type="button"
              onClick={handleStop}
              className="studio-action studio-action-sm studio-action-danger"
            >
              <Square strokeWidth={1.5} className="size-2.5 fill-current" />
              <span>{t('settings.providers.terminal.stopBtn')}</span>
            </button>
          )}
          {status === 'error' && (
            <button
              type="button"
              onClick={onRetry}
              className="studio-action studio-action-sm"
            >
              <RotateCcw strokeWidth={1.5} className="size-3" />
              <span>{t('settings.providers.terminal.retryBtn')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={completing}
            onClick={() => void handleFinishAndRecheck()}
            className="studio-action studio-action-sm studio-action-accent"
          >
            <RefreshCw strokeWidth={1.5} className={`size-3 ${completing ? 'animate-spin' : ''}`} />
            <span>{t('settings.providers.terminal.doneRecheckBtn')}</span>
          </button>
          <button
            type="button"
            aria-label={t('settings.providers.terminal.closeAria')}
            onClick={onClose}
            className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Interactive xterm Viewport */}
      {errorMsg ? (
        <div className="px-3 py-4 text-caption text-rose-600 dark:text-rose-400">
          {errorMsg}
        </div>
      ) : (
        <div
          className="h-[220px] w-full overflow-hidden p-2"
          style={{ backgroundColor: themePreset.surfaceBg }}
          onClick={() => termRef.current?.focus()}
        >
          <div ref={containerRef} className="h-full w-full" />
        </div>
      )}

      {/* Helpful Footer Hint */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3 py-1.5 text-micro text-[var(--ink-muted)]">
        <span className="truncate">
          {t('settings.providers.terminal.installHint')}
        </span>
        {exitCode !== null && (
          <span
            className={`shrink-0 font-mono tabular-nums ${
              exitCode === 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
            }`}
          >
            exit {exitCode}
          </span>
        )}
      </div>
    </div>
  )
}

const codexUpdateErrors: Record<string, DesktopTranslationKey> = {
  permission: 'settings.providers.cli.permission',
  registry: 'settings.providers.cli.registry',
  version: 'settings.providers.cli.version',
  changed: 'settings.providers.cli.changed',
  install: 'settings.providers.cli.install',
  verify: 'settings.providers.cli.verify'
}

function CodexUpdateControls({
  provider,
  state,
  autoUpdate,
  onAutoUpdate,
  onUseBundled
}: {
  provider: AiProviderStatus
  state: CodexUpdateState
  autoUpdate: boolean
  onAutoUpdate: (enabled: boolean) => Promise<void>
  onUseBundled: (path: string) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [pending, setPending] = useState(false)
  const info = state.info?.binaryPath === provider.binaryPath ? state.info : null
  const version = info?.currentVersion ?? provider.version
  const checking = state.phase === 'checking'
  const updating = state.phase === 'updating'
  const busy = pending || checking || updating
  const error = state.error || info?.error
  const available = info?.updateAvailable && info.latestVersion
  const bundled = info?.bundled
  const showAuto = info?.source === 'npm' && (info.canUpdate || autoUpdate)

  const run = async (action: () => Promise<unknown>) => {
    setPending(true)
    try {
      await action()
    } catch {
      toast.push({ kind: 'error', title: t('common.operationFailed') })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="space-y-2 border-y border-[var(--border-hairline)] py-2.5 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1" role="status">
          <span className="font-medium text-[var(--ink-primary)]" title={provider.binaryPath ?? undefined}>
            Codex CLI{version && <span className="ms-1 font-mono tabular-nums">v{version}</span>}
          </span>
          {info?.source === 'npm' && <span className="text-[var(--ink-muted)]">npm</span>}
          {available && !info.canUpdate && (
            <span className="text-[var(--accent-ink)]">
              {t('settings.providers.cli.available', { version: available })}
            </span>
          )}
          {!error && !checking && !updating && !available && !bundled && info?.latestVersion && (
            <span className="text-[var(--ink-muted)]">{t('settings.providers.cli.current')}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => window.tboat.providers.checkCodexUpdate())}
            className="studio-action"
          >
            <RefreshCw strokeWidth={1.5} className={`size-3 ${checking ? 'animate-spin' : ''}`} />
            {checking ? t('settings.providers.cli.checking') : t('settings.providers.cli.check')}
          </button>
          {available && info.canUpdate && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => window.tboat.providers.updateCodex(available))}
              className="studio-action studio-action-accent"
            >
              <Download strokeWidth={1.5} className="size-3.5" />
              {updating
                ? t('settings.providers.cli.updating')
                : t('settings.providers.cli.update', { version: available })}
            </button>
          )}
        </div>
      </div>
      {showAuto && (
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span>{t('settings.providers.cli.auto')}</span>
            <span className="text-[var(--ink-muted)]">{t('settings.providers.cli.autoHint')}</span>
          </div>
          <StudioSwitch
            ariaLabel={t('settings.providers.cli.auto')}
            checked={autoUpdate}
            disabled={busy}
            onChange={(next) => void run(() => onAutoUpdate(next))}
          />
        </div>
      )}
      {info && info.source !== 'npm' && info.source !== 'missing' && (
        <p className="text-[var(--ink-muted)]">
          {info.source === 'bundled'
            ? t('settings.providers.cli.managed')
            : t('settings.providers.cli.external')}
        </p>
      )}
      {bundled && (
        <button
          type="button"
          disabled={busy}
          title={bundled.binaryPath}
          onClick={() => void run(() => onUseBundled(bundled.binaryPath))}
          className="inline-flex items-center gap-1 text-start font-medium text-[var(--accent-ink)] hover:underline disabled:opacity-60"
        >
          {t('settings.providers.cli.useBundled', { version: bundled.version })}
          <ChevronRight strokeWidth={1.5} className="size-3.5 rtl:rotate-180" />
        </button>
      )}
      {state.phase === 'deferred' ? (
        <p role="status" className="text-[var(--ink-secondary)]">{t('settings.providers.cli.deferred')}</p>
      ) : !checking && !updating && (error || state.phase === 'error') && (
        <p role="alert" className="text-rose-700 dark:text-rose-300">
          {t(codexUpdateErrors[error ?? ''] ?? 'common.operationFailed')}
        </p>
      )}
    </div>
  )
}

function ProviderPicker({
  providers,
  selected,
  onSelect,
  adding,
  onAdd
}: {
  providers: AiProviderStatus[]
  selected: AgentKind
  onSelect: (id: AgentKind) => void
  adding: boolean
  onAdd: () => void
}) {
  const { t, locale } = useI18n()
  const addLabel = locale.startsWith('zh') ? '添加提供商' : 'Add provider'

  const statusFor = ({ enabled, installed, authStatus }: AiProviderStatus) => {
    if (!enabled) return { label: t('settings.providers.switch.disabled'), dot: 'border border-current' }
    if (!installed) return { label: t('settings.engines.notInstalled'), dot: 'bg-[var(--ink-muted)]/40' }
    if (authStatus === 'authenticated') return { label: t('settings.providers.status.signedIn'), dot: 'bg-emerald-500' }
    if (authStatus === 'unauthenticated') return { label: t('settings.providers.status.notSignedIn'), dot: 'bg-amber-500' }
    return { label: t('settings.providers.status.installed'), dot: 'bg-[var(--ink-secondary)]' }
  }

  const moveFocus = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const direction = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = index + direction; break
      case 'ArrowLeft': next = index - direction; break
      case 'Home': next = 0; break
      case 'End': next = providers.length - 1; break
      default: return
    }
    event.preventDefault()
    const provider = providers[(next + providers.length) % providers.length]
    onSelect(provider.id)
    document.getElementById(`provider-tab-${provider.id}`)?.focus()
  }

  return (
    <div className="flex items-center gap-3 border-b border-[var(--border-hairline)]">
      <div
        role="tablist"
        aria-label={t('settings.nav.providers.label')}
        className="flex min-w-0 flex-1 flex-wrap gap-1"
      >
        {providers.map((provider, index) => {
          const { id } = provider
          const active = id === selected
          const { label, dot } = statusFor(provider)
          return (
            <button
              key={id}
              type="button"
              role="tab"
              id={`provider-tab-${id}`}
              aria-controls={`provider-panel-${id}`}
              aria-selected={active && !adding}
              tabIndex={active ? 0 : -1}
              onClick={() => onSelect(id)}
              onKeyDown={event => moveFocus(event, index)}
              title={provider.name}
              className={`flex min-w-0 max-w-28 grow basis-[5.35rem] flex-col items-center rounded-t-lg border-b-2 px-1 py-3 transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
                active && !adding
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--ink-primary)]'
                  : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
              }`}
            >
              <EngineIcon kind={id} size={32} className={provider.enabled ? '' : 'opacity-60'} />
              <span className="mt-2 max-w-full truncate text-body-sm font-semibold">{id === 'copilot' ? 'Copilot' : provider.name}</span>
              <span className="mt-0.5 inline-flex max-w-full items-center gap-1.5 px-1 text-micro text-[var(--ink-muted)]">
                <span className={`size-1.5 shrink-0 rounded-full ${dot}`} />
                <span className="truncate" title={label}>{label}</span>
              </span>
            </button>
          )
        })}
      </div>
      <button type="button" className="studio-action shrink-0" aria-expanded={adding} onClick={onAdd}>
        {adding ? <X className="size-4" /> : <Plus className="size-4" />}
        {adding ? t('common.cancel') : addLabel}
      </button>
    </div>
  )
}

export function ProvidersTab({
  initialProvider,
  settings,
  providers,
  modelCatalog,
  accountsState,
  onSelectAccount,
  onUpdateSettings,
  onToggleProvider,
  onRefreshProviders,
  onRefreshCatalog
}: {
  initialProvider?: AgentKind
  settings: AppSettings
  providers: AiProviderStatus[]
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  accountsState?: AgentAccountsState | null
  onSelectAccount?: (provider: AgentProvider, accountId: string) => Promise<void>
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
  onToggleProvider: (agentType: AgentKind, enabled: boolean) => Promise<void>
  onRefreshProviders: (agentType?: AgentKind) => Promise<void>
  onRefreshCatalog: () => Promise<boolean>
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const toast = useToast()
  const [activeTerminal, setActiveTerminal] = useState<ActiveTerminalAction | null>(null)
  const [selected, setSelected] = useState(initialProvider ?? settings.defaultAgentType)
  const [editor, setEditor] = useState<'add' | 'custom' | CustomAgentKind | null>(null)
  const selectedProvider = providers.find(p => p.id === selected) ?? providers[0]
  const visibleProviders = providers.filter(p => p.id === selectedProvider?.id ||
    (p.enabled && (p.installed || settings.enabledAgents[p.id] === true)))
  const availableProviders = providers.filter(p => !visibleProviders.includes(p))
  const [selectedInstallOption, setSelectedInstallOption] = useState<
    Partial<Record<AgentKind, string>>
  >({})
  const [signingOut, setSigningOut] = useState(false)
  const [probingAgent, setProbingAgent] = useState<AgentKind | null>(null)
  const [togglingAgent, setTogglingAgent] = useState<AgentKind | null>(null)
  const [copiedCmdFor, setCopiedCmdFor] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState<Partial<Record<AgentKind, boolean>>>({})
  const [binDrafts, setBinDrafts] = useState<Record<AgentKind, string>>(agentRecord(kind => settings.agentBinaryOverrides?.[kind] || ''))
  const [quotaState, setQuotaState] = useState<QuotaSummaryState | null>(null)
  const [refreshingQuotaFor, setRefreshingQuotaFor] = useState<Partial<Record<AgentKind, boolean>>>({})
  const [codexUpdate, setCodexUpdate] = useState<CodexUpdateState>({ phase: 'idle', info: null })
  const installedCodex = providers.find((p) => p.id === 'codex' && p.installed && p.enabled)

  useEffect(() => {
    const api = window.tboat?.providers
    if (!api?.getCodexUpdate || !installedCodex) return
    let active = true
    let receivedUpdate = false
    const unsubscribe = api.onCodexUpdate((next) => {
      receivedUpdate = true
      setCodexUpdate(next)
    })
    void api.getCodexUpdate().then((current) => {
      if (!active || receivedUpdate) return
      setCodexUpdate(current)
      if (current.phase === 'checking' || current.phase === 'updating') return
      if (!current.info || current.info.binaryPath !== installedCodex.binaryPath ||
          current.info.currentVersion !== installedCodex.version) {
        return api.checkCodexUpdate()
      }
    }).catch(() => {
      if (active) setCodexUpdate({ phase: 'error', info: null })
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [installedCodex?.binaryPath, installedCodex?.version, installedCodex?.installed])

  useEffect(() => {
    setBinDrafts(agentRecord(kind => settings.agentBinaryOverrides?.[kind] || ''))
  }, [settings.agentBinaryOverrides])

  useEffect(() => {
    if (!window.tboat?.quota) return
    let active = true
    void window.tboat.quota
      .get()
      .then((snap) => {
        if (active && snap) setQuotaState(snap)
      })
      .catch(() => undefined)
    const unsub = window.tboat.quota.onUpdate((snap) => {
      if (active) setQuotaState(snap)
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  // Reconcile native credentials & inactive Codex account quotas when Providers tab opens
  const [localAccounts, setLocalAccounts] = useState<AgentAccountsState | null>(accountsState ?? null)
  useEffect(() => {
    if (accountsState) setLocalAccounts(accountsState)
  }, [accountsState])

  useEffect(() => {
    if (!window.tboat?.accounts) return
    let active = true
    void window.tboat.accounts
      .list({ refresh: true, probeNative: true })
      .then((snap) => {
        if (active && snap) setLocalAccounts(snap)
      })
      .catch(() => undefined)
    if (settings.enabledAgents.codex) {
      void window.tboat.accounts
        .refreshQuotas({ provider: 'codex', force: false })
        .then((snap) => {
          if (active && snap) setLocalAccounts(snap)
        })
        .catch(() => undefined)
    }
    const unsub = window.tboat.accounts.onUpdate((snap) => {
      if (active && snap) setLocalAccounts(snap)
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  const effectiveAccounts = localAccounts ?? accountsState ?? null
  const activeCodex = effectiveAccounts?.providers.codex.accounts.find((a) => a.active && !a.needsSignIn)

  const handleRefreshProviderQuota = async (agentType: AgentKind) => {
    if (!window.tboat?.quota) return
    setRefreshingQuotaFor((prev) => ({ ...prev, [agentType]: true }))
    try {
      const next = await window.tboat.quota.refresh({ provider: agentType, force: true })
      if (next) setQuotaState(next)
    } finally {
      setRefreshingQuotaFor((prev) => ({ ...prev, [agentType]: false }))
    }
  }

  const summary = useMemo(() => {
    const total = providers.length
    const enabledCount = providers.filter((p) => p.enabled).length
    const installedCount = providers.filter((p) => p.installed).length
    const authCount = providers.filter((p) => p.installed && p.authStatus === 'authenticated').length
    return { total, enabledCount, installedCount, authCount }
  }, [providers])

  const handleToggle = async (provider: AiProviderStatus, nextEnabled: boolean) => {
    setTogglingAgent(provider.id)
    try {
      await onToggleProvider(provider.id, nextEnabled)
      toast.push({
        kind: 'info',
        title: nextEnabled
          ? t('settings.providers.toast.enabledTitle', { name: provider.name })
          : t('settings.providers.toast.disabledTitle', { name: provider.name }),
        description: nextEnabled
          ? provider.installed
            ? t('settings.providers.toast.enabledInstalledDesc')
            : t('settings.providers.toast.enabledNotInstalledDesc')
          : t('settings.providers.toast.disabledDesc')
      })
    } finally {
      setTogglingAgent(null)
    }
  }

  const handleCodexLogout = async () => {
    if (!activeCodex) return
    setSigningOut(true)
    try {
      const res = await window.tboat.accounts.logout({ provider: 'codex', accountId: activeCodex.id })
      if (res.state) setLocalAccounts(res.state)
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('accounts.toast.signOutFailed'), description: res.error })
        return
      }
      toast.push({ kind: 'success', title: t('accounts.toast.signedOut') })
      await onRefreshProviders('codex')
      await onRefreshCatalog()
      void handleRefreshProviderQuota('codex')
    } finally {
      setSigningOut(false)
    }
  }

  const handleRecheckOne = async (provider: AiProviderStatus) => {
    setProbingAgent(provider.id)
    try {
      await onRefreshProviders(provider.id)
      await onRefreshCatalog()
      if (hasManagedAccounts(provider.id)) void window.tboat?.accounts
        ?.list({ provider: provider.id, refresh: true, probeNative: true })
        .then((snap) => {
          if (snap) setLocalAccounts(snap)
        })
        .catch(() => undefined)
      toast.push({
        kind: 'success',
        title: t('settings.providers.toast.recheckedOne', { name: provider.name })
      })
    } finally {
      setProbingAgent(null)
    }
  }

  const startTerminalAction = (
    agentType: AgentKind,
    action: ProviderActionKind,
    installOptionId?: string
  ) => {
    setActiveTerminal((prev) => ({
      agentType,
      action,
      installOptionId,
      runSeq: (prev?.runSeq ?? 0) + 1
    }))
  }

  const handleTerminalFinished = async (agentType: AgentKind, autoClose = false) => {
    setProbingAgent(agentType)
    try {
      await onRefreshProviders(agentType)
      await onRefreshCatalog()
      if (hasManagedAccounts(agentType)) void window.tboat?.accounts
        ?.list({ provider: agentType, refresh: true, probeNative: true })
        .then((snap) => {
          if (snap) setLocalAccounts(snap)
        })
        .catch(() => undefined)
      if (autoClose) {
        setActiveTerminal((prev) => (prev?.agentType === agentType ? null : prev))
      }
      const label = agentName(agentType)
      toast.push({
        kind: 'success',
        title: t('settings.providers.toast.terminalRechecked', { name: label })
      })
    } finally {
      setProbingAgent(null)
    }
  }

  const handleApplyBinaryOverride = async (kind: AgentKind, nextRaw: string) => {
    const trimmed = nextRaw.trim()
    const nextOverrides: Partial<Record<AgentKind, string>> = {
      ...(settings.agentBinaryOverrides || {})
    }
    // The settings store treats an omitted key as unchanged and an empty value as reset.
    nextOverrides[kind] = trimmed
    await onUpdateSettings({ agentBinaryOverrides: nextOverrides })
    await onRefreshProviders(kind)
    await onRefreshCatalog()
    toast.push({
      kind: 'success',
      title: trimmed
        ? t('settings.providers.toast.binaryUpdated', {
            name: agentName(kind)
          })
        : t('settings.providers.toast.binaryReset')
    })
  }

  return (
    <div className="space-y-6">
      {selectedProvider && (!editor || editor === 'add') && (
        <ProviderPicker
          providers={visibleProviders}
          selected={selectedProvider.id}
          onSelect={id => { setSelected(id); setEditor(null) }}
          adding={editor !== null}
          onAdd={() => setEditor(editor ? null : 'add')}
        />
      )}
      {editor === 'add' && (
        <div className="@container">
          <h2 className="mb-3 text-lg font-semibold text-[var(--ink-primary)]">{zh ? '添加提供商' : 'Add provider'}</h2>
          <div className="grid grid-cols-2 gap-2 @min-[36rem]:grid-cols-3">
            {availableProviders.map(provider => (
              <button
                key={provider.id}
                type="button"
                className="flex min-w-0 items-center gap-3 rounded-lg border border-[var(--border-hairline)] px-3 py-3 text-start transition-colors hover:bg-[var(--bg-hover)]"
                onClick={() => {
                  setSelected(provider.id)
                  setEditor(null)
                  void handleToggle(provider, true)
                }}
              >
                <EngineIcon kind={provider.id} size={26} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body-sm font-semibold">{provider.name}</span>
                  <span className="block truncate text-micro text-[var(--ink-muted)]">
                    {provider.installed ? t('settings.providers.status.installed') : t('settings.engines.notInstalled')}
                  </span>
                </span>
                <Plus className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              </button>
            ))}
            <button type="button" onClick={() => setEditor('custom')}
              className="flex items-center gap-3 rounded-lg border border-dashed border-[var(--border-control)] px-3 py-3 text-start text-body-sm font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]">
              <Plug className="size-6 shrink-0" strokeWidth={1.6} />
              {zh ? '自定义 ACP 代理' : 'Custom ACP agent'}
            </button>
          </div>
        </div>
      )}
      {editor && editor !== 'add' && (
        <CustomAcpForm
          key={editor}
          agents={settings.customAcpAgents ?? {}}
          editing={editor === 'custom' ? undefined : editor}
          onClose={() => setEditor(null)}
          onSave={async (customAcpAgents, id) => {
            await onUpdateSettings({ customAcpAgents })
            await onRefreshProviders(id)
            setSelected(id ?? providers.find(p => p.id !== editor && p.enabled)?.id ?? 'codex')
            setEditor(null)
            await onRefreshCatalog()
          }}
        />
      )}
      {/* Keep panels mounted so switching providers never closes a running setup terminal. */}
      <div hidden={editor !== null}>
        {providers.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-caption text-[var(--ink-muted)]">
            <RefreshCw strokeWidth={1.5} className="size-3.5 animate-spin" />
            <span>{t('settings.providers.detecting')}</span>
          </div>
        ) : (
        providers.map((provider) => {
          const customId = isCustomAgentKind(provider.id) ? provider.id : null
          const models = modelCatalog[provider.id]?.models || []
          const isProbing = probingAgent === provider.id
          const isToggling = togglingAgent === provider.id
          const isTerminalHere = activeTerminal?.agentType === provider.id
          const isAdvOpen = Boolean(advancedOpen[provider.id])
          const isUpdating = provider.id === 'codex' && codexUpdate.phase === 'updating'
          const savedOverride = settings.agentBinaryOverrides?.[provider.id] || ''
          const chosenInstallId =
            selectedInstallOption[provider.id] || provider.installOptions[0]?.id || ''
          const activeInstallOpt =
            provider.installOptions.find((o) => o.id === chosenInstallId) ||
            provider.installOptions[0]
          const installCmd = activeInstallOpt?.command || provider.installCommand

          return (
            <div
              key={provider.id}
              role="tabpanel"
              id={`provider-panel-${provider.id}`}
              aria-labelledby={`provider-tab-${provider.id}`}
              hidden={provider.id !== selectedProvider?.id}
              className="space-y-4"
            >
              {/* Provider identity and enable switch */}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2.5">
                    <h2 className="text-lg font-semibold text-[var(--ink-primary)]">
                      {provider.name}
                    </h2>
                    {provider.name !== provider.vendor && (
                      <span className="text-caption text-[var(--ink-muted)]">{provider.vendor}</span>
                    )}
                  </div>
                  <p className="mt-1 break-all text-caption leading-relaxed text-[var(--ink-muted)]">
                    {provider.description}
                  </p>
                </div>

                {/* User Enable/Disable Switch */}
                <div className="flex shrink-0 items-center gap-2 pt-0.5">
                  <span className="text-micro font-medium text-[var(--ink-muted)]">
                    {provider.enabled
                      ? t('settings.providers.switch.enabled')
                      : t('settings.providers.switch.disabled')}
                  </span>
                  <StudioSwitch
                    checked={provider.enabled}
                    disabled={isToggling}
                    ariaLabel={t('settings.providers.switch.aria', { name: provider.name })}
                    onChange={(checked) => void handleToggle(provider, checked)}
                  />
                </div>
              </div>

              {/* Provider status */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 empty:hidden">
                {/* Installation Status */}
                {provider.installed && (
                  <span className="studio-meta gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                    <span>{t('settings.providers.status.installed')}</span>
                    {provider.version && provider.id !== 'codex' && (
                      <span className="font-mono tabular-nums opacity-90">v{provider.version}</span>
                    )}
                  </span>
                )}

                {/* Account Auth Status (when installed) */}
                {provider.installed && provider.authStatus === 'authenticated' && (
                  <span className="studio-meta font-medium text-[var(--accent-ink)]">
                    <CheckCircle2 strokeWidth={1.5} className="size-3" />
                    <span>
                      {t('settings.providers.status.signedIn')}
                      {provider.authDetail ? ` · ${provider.authDetail}` : ''}
                    </span>
                  </span>
                )}
                {provider.installed && provider.authStatus === 'unauthenticated' && (
                  <span className="studio-meta font-medium text-amber-700 dark:text-amber-400">
                    <AlertCircle strokeWidth={1.5} className="size-3" />
                    <span>{t('settings.providers.status.notSignedIn')}</span>
                  </span>
                )}
                {provider.installed && provider.authStatus === 'unknown' && (
                  <span className="studio-meta font-medium text-[var(--ink-secondary)]">
                    <HelpCircle strokeWidth={1.5} className="size-3" />
                    <span>
                      {isProbing
                        ? t('settings.providers.status.checkingAuth')
                        : t('settings.providers.status.unknownAuth')}
                    </span>
                  </span>
                )}

                {/* Models count when enabled & installed */}
                {provider.enabled && provider.installed && models.length > 0 && (
                  <span className="studio-meta tabular-nums">
                    <Cpu strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
                    <span>
                      {t('settings.providers.status.modelsCount', { count: models.length })}
                    </span>
                  </span>
                )}

                {/* Disabled indicator */}
                {!provider.enabled && (
                  <span className="studio-meta">
                    {t('settings.providers.status.disabledHint')}
                  </span>
                )}
              </div>

              {provider.id === 'codex' && provider.installed && provider.enabled && (
                <CodexUpdateControls
                  provider={provider}
                  state={codexUpdate}
                  autoUpdate={settings.autoUpdateCodex}
                  onAutoUpdate={(autoUpdateCodex) => onUpdateSettings({ autoUpdateCodex })}
                  onUseBundled={(binaryPath) => handleApplyBinaryOverride('codex', binaryPath)}
                />
              )}

              {/* Embedded Live Quota Telemetry */}
              {provider.installed && provider.enabled && hasQuotaDetails(provider.id, quotaState) && (
                <ProviderQuotaCard
                  provider={provider.id}
                  snapshot={quotaState?.providers?.[provider.id]}
                  accountsSnapshot={hasManagedAccounts(provider.id) ? effectiveAccounts?.providers?.[provider.id] : undefined}
                  displayMode={settings.quotaDisplayMode ?? 'used'}
                  refreshing={Boolean(refreshingQuotaFor[provider.id])}
                  variant="embedded"
                  onRefresh={(p) => void handleRefreshProviderQuota(p)}
                />
              )}

              {/* Multi-Account Switching & Vault Management (Orca-inspired) */}
              {provider.installed && hasManagedAccounts(provider.id) && (
                <ProviderAccountsManager
                  key={provider.id}
                  provider={provider.id}
                  snapshot={effectiveAccounts?.providers?.[provider.id]}
                  settings={settings}
                  installed={provider.installed}
                  loginHint={provider.loginHint}
                  authStatus={provider.authStatus}
                  displayMode={settings.quotaDisplayMode ?? 'used'}
                  onSelectAccount={async (prov, accountId) => {
                    if (onSelectAccount) {
                      await onSelectAccount(prov, accountId)
                    } else if (window.tboat?.accounts) {
                      const res = await window.tboat.accounts.select({ provider: prov, accountId })
                      if (res.state) setLocalAccounts(res.state)
                    }
                    await onRefreshProviders(prov)
                    await onRefreshCatalog()
                  }}
                  onAccountsChanged={async () => {
                    await onRefreshProviders(provider.id)
                    await onRefreshCatalog()
                    void handleRefreshProviderQuota(provider.id)
                  }}
                />
              )}

              {/* CLI Install Command Preview (prominently shown when NOT installed) */}
              {customId && provider.authStatus !== 'authenticated' && (
                <p className="text-caption text-[var(--ink-secondary)]">
                  {!provider.installed
                    ? (zh ? '未找到可执行文件，请检查程序路径。' : 'Executable not found. Check the program path.')
                    : provider.authStatus === 'unauthenticated' ? provider.loginHint
                    : (zh ? '若代理不支持 auth/status，请在代理配置中填写登录检查参数。' : 'For agents without auth/status, configure sign-in check arguments.')}
                </p>
              )}
              {!customId && !provider.installed && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-micro font-medium text-[var(--ink-secondary)]">
                      {t('settings.providers.installCmdTitle')}
                    </span>
                    {provider.installOptions.length > 1 && (
                      <div className="inline-flex items-center gap-1">
                        {provider.installOptions.map((opt) => {
                          const active = opt.id === activeInstallOpt?.id
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() =>
                                setSelectedInstallOption((prev) => ({
                                  ...prev,
                                  [provider.id]: opt.id
                                }))
                              }
                              aria-pressed={active}
                              className="studio-action studio-action-sm"
                            >
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                  <div className="studio-inset flex items-center justify-between gap-2 px-2.5 py-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-caption text-[var(--ink-primary)]">
                      $ {installCmd}
                    </code>
                    <button
                      type="button"
                      onClick={async () => {
                        if (await copyText(installCmd)) {
                          setCopiedCmdFor(`${provider.id}-install`)
                          toast.push({
                            kind: 'success',
                            title: t('settings.providers.copiedInstallCmdToast')
                          })
                          window.setTimeout(() => setCopiedCmdFor(null), 1600)
                        }
                      }}
                      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    >
                      {copiedCmdFor === `${provider.id}-install` ? (
                        <Check strokeWidth={1.5} className="size-3 text-emerald-500" />
                      ) : (
                        <Copy strokeWidth={1.5} className="size-3" />
                      )}
                      <span>
                        {copiedCmdFor === `${provider.id}-install`
                          ? t('common.copied')
                          : t('common.copy')}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* Primary Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  {customId ? (
                    <button type="button" className="studio-action" onClick={() => setEditor(customId)}>
                      <Plug className="size-3.5" />
                      {zh ? '配置代理' : 'Configure agent'}
                    </button>
                  ) : !provider.installed ? (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          startTerminalAction(provider.id, 'install', activeInstallOpt?.id)
                        }
                        className="studio-action studio-action-accent"
                      >
                        <Download strokeWidth={1.5} className="size-3.5" />
                        <span>
                          {t('settings.providers.installCliBtn', { name: provider.name })}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled
                        title={t('settings.providers.signInDisabledTitle')}
                        className="studio-action cursor-not-allowed"
                      >
                        <LogIn strokeWidth={1.5} className="size-3.5" />
                        <span>{t('settings.providers.signInBtn')}</span>
                      </button>
                    </>
                  ) : provider.id === 'codex' && activeCodex && provider.authStatus === 'authenticated' ? (
                    <button
                      type="button"
                      disabled={signingOut}
                      onClick={() => void handleCodexLogout()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-caption font-medium text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-rose-600 disabled:opacity-50 dark:hover:text-rose-400"
                    >
                      <LogOut strokeWidth={1.5} className="size-3.5" />
                      <span>{t('settings.providers.signOutBtn')}</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    disabled={isProbing}
                    onClick={() => void handleRecheckOne(provider)}
                    className="studio-action"
                  >
                    <RefreshCw strokeWidth={1.5} className={`size-3 ${isProbing ? 'animate-spin' : ''}`} />
                    <span>{t('settings.providers.recheckBtn')}</span>
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void window.tboat?.app.openExternal(provider.docsUrl)}
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    title={t('settings.providers.docsTitle')}
                  >
                    <span>{t('settings.providers.docsBtn')}</span>
                    <ExternalLink strokeWidth={1.5} className="size-3" />
                  </button>
                  {!customId && <button
                    type="button"
                    onClick={() =>
                      setAdvancedOpen((prev) => ({ ...prev, [provider.id]: !isAdvOpen }))
                    }
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {isAdvOpen ? (
                      <ChevronDown strokeWidth={1.5} className="size-3" />
                    ) : (
                      <ChevronRight strokeWidth={1.5} className="size-3" />
                    )}
                    <span>
                      {savedOverride
                        ? t('settings.providers.advancedOverride')
                        : t('settings.providers.advancedDefault')}
                    </span>
                  </button>}
                </div>
              </div>

              {/* CLI installation terminal */}
              {isTerminalHere && activeTerminal && (
                <div className="pt-1">
                  <ProviderActionTerminal
                    provider={provider}
                    action={activeTerminal.action}
                    installOptionId={activeTerminal.installOptionId}
                    runSeq={activeTerminal.runSeq}
                    settings={settings}
                    onFinished={handleTerminalFinished}
                    onRetry={() =>
                      startTerminalAction(
                        activeTerminal.agentType,
                        activeTerminal.action,
                        activeTerminal.installOptionId
                      )
                    }
                    onClose={() => setActiveTerminal(null)}
                  />
                </div>
              )}

              {/* Collapsible Advanced Configuration (Binary Path Override + Reinstall) */}
              {isAdvOpen && (
                <div className="space-y-3 border-t border-[var(--border-hairline)] pt-3">
                  {provider.binaryPath && (
                    <div className="flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
                      <span className="shrink-0">{t('settings.providers.detectedPath')}</span>
                      <code className="truncate font-mono text-[var(--ink-secondary)]">
                        {provider.binaryPath}
                      </code>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <div className="text-micro font-medium text-[var(--ink-muted)]">
                      {t('settings.providers.customPathLabel')} <code className="font-mono">{provider.binaryName}</code>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        value={binDrafts[provider.id]}
                        onChange={(e) =>
                          setBinDrafts((prev) => ({ ...prev, [provider.id]: e.target.value }))
                        }
                        placeholder={
                          provider.id === 'codex'
                            ? t('settings.providers.customPathPlaceholderCodex')
                            : provider.id === 'antigravity' ? t('settings.providers.customPathPlaceholderAgy') : provider.binaryName
                        }
                        className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)]/45 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={isUpdating || binDrafts[provider.id].trim() === savedOverride}
                        onClick={() =>
                          void handleApplyBinaryOverride(provider.id, binDrafts[provider.id])
                        }
                        className="h-8 shrink-0 rounded-lg bg-[var(--accent)] px-3 text-caption font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-35"
                      >
                        {t('settings.providers.applyBtn')}
                      </button>
                      {savedOverride && (
                        <button
                          type="button"
                          disabled={isUpdating}
                          onClick={() => void handleApplyBinaryOverride(provider.id, '')}
                          className="studio-action shrink-0"
                        >
                          <RotateCcw strokeWidth={1.5} className="size-3" />
                          <span>{t('settings.providers.autoBtn')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {provider.installed && provider.id !== 'codex' && (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-micro font-medium text-[var(--ink-muted)]">
                          {t('settings.providers.reinstallTitle')}
                        </span>
                        {provider.installOptions.length > 1 && (
                          <div className="inline-flex items-center gap-1">
                            {provider.installOptions.map((opt) => {
                              const active = opt.id === activeInstallOpt?.id
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() =>
                                    setSelectedInstallOption((prev) => ({
                                      ...prev,
                                      [provider.id]: opt.id
                                    }))
                                  }
                                  aria-pressed={active}
                                  className="studio-action studio-action-sm"
                                >
                                  {opt.label}
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <code className="studio-inset min-w-0 flex-1 truncate px-2.5 py-1.5 font-mono text-caption text-[var(--ink-secondary)]">
                          {installCmd}
                        </code>
                        <button
                          type="button"
                          onClick={() =>
                            startTerminalAction(provider.id, 'install', activeInstallOpt?.id)
                          }
                          className="studio-action shrink-0"
                        >
                          <Download strokeWidth={1.5} className="size-3" />
                          <span>{t('settings.providers.runUpdateBtn')}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })
        )}
      </div>

      {!editor && <>
      {/* Quota Display Preferences */}
      <StudioGroupCard>
        <StudioSettingRow
          title={t('quota.settings.showInStatusBar.title')}
          description={t('quota.settings.showInStatusBar.desc')}
          control={
            <StudioSwitch
              checked={settings.showQuotaInStatusBar !== false}
              ariaLabel={t('quota.settings.showInStatusBar.title')}
              onChange={(checked) => void onUpdateSettings({ showQuotaInStatusBar: checked })}
            />
          }
        />
        <StudioSettingRow
          title={t('quota.settings.displayMode.title')}
          description={t('quota.settings.displayMode.desc')}
          control={
            <StudioSegmented<QuotaDisplayMode>
              value={settings.quotaDisplayMode ?? 'used'}
              options={[
                { value: 'used', label: t('quota.mode.used') },
                { value: 'remaining', label: t('quota.mode.remaining') }
              ]}
              onChange={(mode) => void onUpdateSettings({ quotaDisplayMode: mode })}
            />
          }
        />
      </StudioGroupCard>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-2">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <div className="mt-0.5 shrink-0 text-[var(--ink-secondary)]">
            <ShieldCheck strokeWidth={1.5} className="size-4" />
          </div>
          <div className="min-w-0">
            <div className="text-body-sm font-semibold text-[var(--ink-primary)]">
              {t('settings.providers.byos.title')}
            </div>
            <div className="mt-0.5 text-caption leading-relaxed text-[var(--ink-muted)]">
              {t('settings.providers.byos.desc')}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-micro tabular-nums">
          <span className="font-medium text-[var(--ink-secondary)]">
            {t('settings.providers.summary.enabled', {
              count: summary.enabledCount,
              total: summary.total
            })}
          </span>
          <span className="font-medium text-emerald-700 dark:text-emerald-400">
            {t('settings.providers.summary.installed', {
              count: summary.installedCount,
              total: summary.total
            })}
          </span>
          <span className="font-medium text-[var(--accent-ink)]">
            {t('settings.providers.summary.signedIn', {
              count: summary.authCount,
              total: summary.total
            })}
          </span>
        </div>
      </div>
      </>}
    </div>
  )
}
