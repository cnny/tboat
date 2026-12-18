import { agentName } from '@tboat/protocol'
import { LOCAL_CLI_ACCOUNT_ID } from '../../shared/agents'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  Users,
  X
} from 'lucide-react'
import type {
  AgentAccountItem,
  AgentAccountMutationResult,
  AgentAccountQuotaPreview,
  AgentProvider,
  AiProviderAuthStatus,
  AppSettings,
  ProviderAccountsSnapshot,
  QuotaDisplayMode
} from '../../shared/types'
import { useI18n } from '../i18n'
import { getTerminalThemePreset, resolveTerminalFontFamily } from '../lib/studioPresets'
import { copyText } from '../lib/utils'
import { extractAuthUrl } from '../lib/auth-url'
import { useToast } from './Toast'

function formatMiniQuota(
  preview: AgentAccountQuotaPreview | null | undefined,
  displayMode: QuotaDisplayMode
): string | null {
  if (!preview || preview.status !== 'ok') return null
  const fmt = (used: number): number => {
    const clamped = Math.round(Math.min(100, Math.max(0, used)))
    return displayMode === 'remaining' ? Math.max(0, 100 - clamped) : clamped
  }
  const parts: string[] = []
  if (typeof preview.sessionUsedPercent === 'number') {
    const hrs =
      preview.sessionWindowMinutes && preview.sessionWindowMinutes > 0
        ? `${Math.round(preview.sessionWindowMinutes / 60)}h`
        : '5h'
    parts.push(`${hrs} ${fmt(preview.sessionUsedPercent)}%`)
  }
  if (typeof preview.weeklyUsedPercent === 'number') {
    const days =
      preview.weeklyWindowMinutes && preview.weeklyWindowMinutes >= 1440
        ? `${Math.round(preview.weeklyWindowMinutes / 1440)}d`
        : '7d'
    parts.push(`${days} ${fmt(preview.weeklyUsedPercent)}%`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function miniQuotaToneClass(preview: AgentAccountQuotaPreview | null | undefined): string {
  if (!preview || preview.status !== 'ok') return 'text-[var(--ink-muted)]'
  const peak = Math.max(preview.sessionUsedPercent ?? 0, preview.weeklyUsedPercent ?? 0)
  if (peak >= 90) return 'text-rose-600 dark:text-rose-400'
  if (peak >= 75) return 'text-amber-600 dark:text-amber-400'
  return 'text-[var(--ink-muted)]'
}

// ─── Active Embedded Account Login Terminal ───────────────────────────────

export interface ActiveAccountLoginSession {
  provider: AgentProvider
  loginSessionId: string
  ptyId: string
  command: string
  title: string
  kind: 'add' | 'reauthenticate'
  local?: boolean
}

export function AccountLoginTerminal({
  session,
  loginHint,
  settings,
  onSaved,
  onCancelled
}: {
  session: ActiveAccountLoginSession
  loginHint?: string
  settings: AppSettings
  onSaved: (result: AgentAccountMutationResult) => Promise<void> | void
  onCancelled: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const ptyIdRef = useRef<string | null>(session.ptyId)
  const finishingRef = useRef(false)

  const [status, setStatus] = useState<'running' | 'finishing' | 'error'>('running')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [detectedAuthUrl, setDetectedAuthUrl] = useState<string | null>(null)
  const [copiedUrl, setCopiedUrl] = useState(false)

  const themePreset = useMemo(
    () => getTerminalThemePreset(settings.terminalTheme),
    [settings.terminalTheme]
  )
  const termFontFamily = useMemo(
    () => resolveTerminalFontFamily(settings.terminalFontFamily),
    [settings.terminalFontFamily]
  )

  const finishCapture = async () => {
    if (finishingRef.current || !window.tboat?.accounts) return
    finishingRef.current = true
    setStatus('finishing')
    setErrorMsg(null)
    try {
      const res = await window.tboat.accounts.finishLogin({
        provider: session.provider,
        loginSessionId: session.loginSessionId
      })
      if (res.ok) {
        await onSaved(res)
      } else {
        finishingRef.current = false
        setStatus('error')
        setErrorMsg(res.error || t('accounts.toast.loginCaptureFailed'))
      }
    } catch (err) {
      finishingRef.current = false
      setStatus('error')
      setErrorMsg(err instanceof Error ? err.message : t('accounts.toast.loginCaptureFailed'))
    }
  }

  const finishCaptureRef = useRef(finishCapture)
  finishCaptureRef.current = finishCapture

  useEffect(() => {
    const el = containerRef.current
    if (!el || !window.tboat?.terminal) return

    ptyIdRef.current = session.ptyId
    let urlTailBuffer = ''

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

    term.writeln(`\x1b[90m$ ${session.command}\x1b[0m\r\n`)

    requestAnimationFrame(() => {
      try {
        fitAddon.fit()
        if (ptyIdRef.current) {
          void window.tboat.terminal.resize(ptyIdRef.current, term.cols, term.rows)
        }
        term.focus()
      } catch {
        // ignore
      }
    })

    const unsubData = window.tboat.terminal.onData((ev) => {
      if (ev.ptyId !== ptyIdRef.current) return
      term.write(ev.data)
      urlTailBuffer = (urlTailBuffer + ev.data).slice(-4000)
      const found = extractAuthUrl(urlTailBuffer)
      if (found) setDetectedAuthUrl(found)
    })

    const unsubExit = window.tboat.terminal.onExit((ev) => {
      if (ev.ptyId !== ptyIdRef.current) return
      ptyIdRef.current = null
      setDetectedAuthUrl(null)
      const code = ev.exitCode ?? 1
      if (code === 0) {
        term.writeln(`\r\n\x1b[32m[${t('accounts.terminal.capturing')}]\x1b[0m`)
        void finishCaptureRef.current()
      } else if (!finishingRef.current) {
        setStatus('error')
        setErrorMsg(t('settings.providers.terminal.exitedWithCode', { code }))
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

    return () => {
      observer.disconnect()
      inputDisp.dispose()
      unsubData()
      unsubExit()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [session.loginSessionId, session.ptyId, session.command, settings.terminalCursorStyle, settings.terminalFontSize, termFontFamily, themePreset.xterm, t])

  const handleCancel = async () => {
    ptyIdRef.current = null
    await window.tboat?.accounts
      ?.cancelLogin({ provider: session.provider, loginSessionId: session.loginSessionId })
      .catch(() => undefined)
    onCancelled()
  }

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-secondary)]" />
          <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
            {session.title}
          </span>
          <span className="studio-meta font-medium text-[var(--accent-ink)]">
            {status === 'finishing' ? (
              <>
                <Loader2 strokeWidth={1.5} className="size-2.5 animate-spin" />
                <span>{t('accounts.terminal.saving')}</span>
              </>
            ) : status === 'error' ? (
              <span className="text-rose-600 dark:text-rose-400">{t('accounts.terminal.failed')}</span>
            ) : (
              <>
                <span className="size-1.5 rounded-full bg-[var(--accent)] animate-pulse" />
                <span>{t('accounts.terminal.waiting')}</span>
              </>
            )}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={status === 'finishing'}
            onClick={() => void finishCapture()}
            className="studio-action studio-action-sm studio-action-accent"
          >
            {status === 'finishing' ? (
              <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
            ) : (
              <Check strokeWidth={1.5} className="size-3" />
            )}
            <span>{t('accounts.terminal.doneSaveBtn')}</span>
          </button>

          <button
            type="button"
            onClick={() => void handleCancel()}
            className="studio-action studio-action-sm studio-action-danger"
          >
            <Square strokeWidth={1.5} className="size-2.5 fill-current" />
            <span>{t('common.cancel')}</span>
          </button>
        </div>
      </div>

      {detectedAuthUrl && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--accent-soft)]/50 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-micro text-[var(--ink-primary)]">
            <Link2 strokeWidth={1.5} className="size-3 shrink-0 text-[var(--accent-ink)]" />
            <span className="shrink-0 font-medium">{t('settings.providers.terminal.authLinkDetected')}</span>
            <span className="truncate font-mono text-[var(--ink-muted)]" title={detectedAuthUrl}>
              {detectedAuthUrl}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void window.tboat?.app.openExternal(detectedAuthUrl)}
              className="studio-action studio-action-sm studio-action-accent"
            >
              <ExternalLink strokeWidth={1.5} className="size-3" />
              <span>{t('settings.providers.terminal.openInBrowserBtn')}</span>
            </button>
            <button
              type="button"
              onClick={async () => {
                if (await copyText(detectedAuthUrl)) {
                  setCopiedUrl(true)
                  toast.push({ kind: 'success', title: t('settings.providers.terminal.copiedLinkToast') })
                  window.setTimeout(() => setCopiedUrl(false), 1600)
                }
              }}
              className="studio-action studio-action-sm"
            >
              {copiedUrl ? (
                <Check strokeWidth={1.5} className="size-3 text-emerald-500" />
              ) : (
                <Copy strokeWidth={1.5} className="size-3" />
              )}
              <span>{copiedUrl ? t('common.copied') : t('settings.providers.terminal.copyLinkBtn')}</span>
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 border-b border-rose-500/20 bg-rose-500/10 px-3 py-1.5 text-micro text-rose-700 dark:text-rose-300">
          <AlertCircle strokeWidth={1.5} className="size-3.5 shrink-0" />
          <span className="flex-1">{errorMsg}</span>
        </div>
      )}

      <div
        ref={containerRef}
        className="h-48 w-full px-2 py-1.5"
        style={{ background: themePreset.xterm.background }}
      />

      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-micro text-[var(--ink-muted)]">
        <span>
          {session.local && <span>{t('accounts.localSignIn')} </span>}
          {session.provider === 'codex'
            ? t('accounts.terminal.codexHint')
            : session.provider === 'antigravity' ? t('accounts.terminal.agyHint') : loginHint}
        </span>
      </div>
    </div>
  )
}

// ─── Full Provider Accounts Manager (embedded inside ProvidersTab) ────────

function accountRows(
  provider: AgentProvider, snapshot: ProviderAccountsSnapshot | null | undefined, localLabel: string, authenticated = false
): AgentAccountItem[] {
  const managed = snapshot?.accounts ?? []
  const local = snapshot?.systemDefault
  const active = !snapshot?.activeAccountId
  if (!local?.hasAuth && !(active && authenticated)) {
    return managed
  }
  return [{
    id: LOCAL_CLI_ACCOUNT_ID, provider, active, label: local?.email || localLabel,
    email: local?.email ?? null, displayName: null, secondaryLabel: local?.email ? localLabel : null,
    authKind: 'unknown', providerAccountId: null, planType: null, workspaceLabel: null,
    createdAt: 0, updatedAt: 0, lastAuthenticatedAt: null, needsSignIn: false, quota: local?.quota
  }, ...managed]
}

export interface ProviderAccountsManagerProps {
  provider: AgentProvider
  snapshot: ProviderAccountsSnapshot | null | undefined
  settings: AppSettings
  installed: boolean
  loginHint: string
  authStatus: AiProviderAuthStatus
  displayMode: QuotaDisplayMode
  onSelectAccount: (provider: AgentProvider, accountId: string) => Promise<void>
  onAccountsChanged?: () => Promise<void> | void
}

export function ProviderAccountsManager({
  provider,
  snapshot,
  settings,
  installed,
  loginHint,
  authStatus,
  displayMode,
  onSelectAccount,
  onAccountsChanged
}: ProviderAccountsManagerProps): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()

  const [switchingKey, setSwitchingKey] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [startingLogin, setStartingLogin] = useState(false)
  const [activeLogin, setActiveLogin] = useState<ActiveAccountLoginSession | null>(null)
  const mounted = useRef(false)
  const pendingLogin = useRef<string | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const loginSessionId = pendingLogin.current
      if (loginSessionId) void window.tboat?.accounts?.cancelLogin({ provider, loginSessionId })
    }
  }, [provider])

  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  const accounts = accountRows(provider, snapshot, t('accounts.localCli'), authStatus === 'authenticated')

  const handleSelect = async (accountId: string) => {
    setSwitchingKey(accountId)
    try {
      await onSelectAccount(provider, accountId)
    } finally {
      setSwitchingKey(null)
    }
  }

  const handleRefresh = async () => {
    if (!window.tboat?.accounts) return
    setRefreshing(true)
    try {
      await window.tboat.accounts.list({
        provider,
        refresh: true,
        probeNative: true
      })
      if (provider === 'codex') {
        await window.tboat.accounts.refreshQuotas({ provider: 'codex', force: true })
      }
      await onAccountsChanged?.()
    } finally {
      setRefreshing(false)
    }
  }

  const handleLogin = async (accountId?: string) => {
    if (!window.tboat?.accounts) return
    setStartingLogin(true)
    try {
      const res = accountId
        ? await window.tboat.accounts.reauthenticate({ provider, accountId })
        : await window.tboat.accounts.add({ provider, mode: 'login' })
      if (res.ok && res.loginSessionId && res.ptyId) {
        if (!mounted.current) {
          await window.tboat.accounts.cancelLogin({ provider, loginSessionId: res.loginSessionId })
          return
        }
        pendingLogin.current = res.loginSessionId
        setActiveLogin({
          provider,
          loginSessionId: res.loginSessionId,
          ptyId: res.ptyId,
          command: res.command || agentName(provider),
          title: res.title || t(accountId ? 'accounts.action.reauthenticate' : 'accounts.action.addAccount'),
          local: accountId === LOCAL_CLI_ACCOUNT_ID,
          kind: accountId ? 'reauthenticate' : 'add'
        })
      } else {
        toast.push({
          kind: 'error',
          title: t('accounts.toast.startLoginFailed'),
          description: res.error
        })
      }
    } finally {
      setStartingLogin(false)
    }
  }

  const handleSaveRename = async (accountId: string) => {
    if (!window.tboat?.accounts) return
    const res = await window.tboat.accounts.rename({
      provider,
      accountId,
      displayName: renameDraft.trim() || null
    })
    setRenamingId(null)
    if (!res.ok) {
      toast.push({ kind: 'error', title: t('accounts.toast.renameFailed'), description: res.error })
    }
  }

  const handleRemove = async (account: AgentAccountItem) => {
    if (!window.tboat?.accounts) return
    setRemovingId(account.id)
    try {
      const res = await window.tboat.accounts.remove({ provider, accountId: account.id })
      setConfirmRemoveId(null)
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: t('accounts.toast.removed', { account: account.label })
        })
        await onAccountsChanged?.()
      } else {
        toast.push({
          kind: 'error',
          title: t('accounts.toast.removeFailed'),
          description: res.error
        })
      }
    } finally {
      setRemovingId(null)
    }
  }

  return (
    <div className="space-y-2.5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Users strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          <span className="text-caption font-medium text-[var(--ink-primary)]">
            {t('accounts.section.title')}
          </span>
          {accounts.length > 0 && (
            <span className="studio-meta font-mono tabular-nums">
              {accounts.length}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={startingLogin || !installed || Boolean(activeLogin)}
            onClick={() => void handleLogin()}
            className="studio-action studio-action-sm studio-action-accent"
          >
            {startingLogin ? (
              <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
            ) : (
              <Plus strokeWidth={1.5} className="size-3" />
            )}
            <span>{t('accounts.action.addAccount')}</span>
          </button>

          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title={t('accounts.action.refresh')}
            aria-label={t('accounts.action.refresh')}
            className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
          >
            <RefreshCw strokeWidth={1.5} className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Unsupported / Keychain Warning */}
      {snapshot?.unsupportedReason && (
        <div className="flex items-start gap-2 rounded-md bg-amber-500/10 px-2.5 py-2 text-micro text-amber-800 dark:text-amber-300">
          <AlertCircle strokeWidth={1.5} className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 leading-snug">{snapshot.unsupportedReason}</span>
        </div>
      )}

      {/* Account Rows List */}
      <div className="space-y-1.5">
        {accounts.map((acc) => {
          const isSwitching = switchingKey === acc.id
          const isRenaming = renamingId === acc.id
          const isConfirmingRemove = confirmRemoveId === acc.id
          const isRemoving = removingId === acc.id
          const miniQuota = formatMiniQuota(acc.quota, displayMode)
          const removeBlocked = provider === 'antigravity' && acc.active

          return (
            <div
              key={acc.id}
              className={`group flex items-center justify-between gap-2 rounded-md px-2.5 py-2 transition-colors ${
                acc.active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
              }`}
            >
              {isRenaming ? (
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <input
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleSaveRename(acc.id)
                      } else if (e.key === 'Escape') {
                        setRenamingId(null)
                      }
                    }}
                    placeholder={acc.email || t('accounts.rename.placeholder')}
                    className="h-7 min-w-0 flex-1 rounded-md border border-[var(--accent)]/45 bg-[var(--bg-canvas)] px-2 text-caption text-[var(--ink-primary)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSaveRename(acc.id)}
                    className="inline-flex h-7 items-center rounded-md bg-[var(--accent)] px-2 text-micro font-medium text-[var(--accent-fg)]"
                  >
                    {t('common.save')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingId(null)}
                    className="flex size-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
                  >
                    <X strokeWidth={1.5} className="size-3.5" />
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={switchingKey !== null || acc.active || acc.needsSignIn || Boolean(activeLogin)}
                    onClick={() => void handleSelect(acc.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
                  >
                    <span
                      className={`flex size-4 shrink-0 items-center justify-center rounded-full border ${
                        acc.active
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                          : 'border-[var(--border-strong)] bg-transparent'
                      }`}
                    >
                      {isSwitching ? (
                        <Loader2 strokeWidth={2} className="size-2.5 animate-spin text-[var(--accent-ink)]" />
                      ) : acc.active ? (
                        <Check strokeWidth={2.5} className="size-2.5" />
                      ) : null}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                          {acc.label}
                        </span>
                        {acc.planType && (
                          <span className="studio-meta font-medium text-[var(--ink-secondary)]">
                            {acc.planType}
                          </span>
                        )}
                        {acc.active && (
                          <span className="studio-meta font-medium text-[var(--accent-ink)]">
                            {t('accounts.badge.active')}
                          </span>
                        )}
                        {acc.needsSignIn && (
                          <span className="studio-meta font-medium text-amber-700 dark:text-amber-400">
                            {t('accounts.badge.needsSignIn')}
                          </span>
                        )}
                      </div>
                      {acc.secondaryLabel && (
                        <div className="mt-0.5 truncate text-micro text-[var(--ink-muted)]">
                          {acc.secondaryLabel}
                        </div>
                      )}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    {miniQuota && (
                      <span
                        className={`mr-1 font-mono text-micro tabular-nums ${miniQuotaToneClass(acc.quota)}`}
                      >
                        {miniQuota}
                      </span>
                    )}

                    {isConfirmingRemove ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={isRemoving}
                          onClick={() => void handleRemove(acc)}
                          className="inline-flex h-6 items-center gap-1 rounded-md bg-rose-600 px-2 text-micro font-medium text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {isRemoving && <Loader2 strokeWidth={1.5} className="size-2.5 animate-spin" />}
                          <span>{t('accounts.action.confirmRemove')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveId(null)}
                          className="h-6 rounded-md px-1.5 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
                        >
                          {t('common.cancel')}
                        </button>
                      </div>
                    ) : (
                      <>
                        {!acc.active && !acc.needsSignIn && (
                          <button
                            type="button"
                            disabled={switchingKey !== null || Boolean(activeLogin)}
                            onClick={() => void handleSelect(acc.id)}
                            className="studio-action studio-action-sm"
                          >
                            {t('accounts.action.use')}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={startingLogin || Boolean(activeLogin) || switchingKey !== null}
                          onClick={() => void handleLogin(acc.id)}
                          className="studio-action studio-action-sm"
                        >
                          {t('accounts.action.reauthenticate')}
                        </button>
                        {acc.id !== LOCAL_CLI_ACCOUNT_ID && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingId(acc.id)
                                setRenameDraft(acc.displayName || '')
                              }}
                              title={t('accounts.action.rename')}
                              aria-label={t('accounts.action.rename')}
                              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                            >
                              <Pencil strokeWidth={1.5} className="size-3" />
                            </button>
                            <button
                              type="button"
                              disabled={removeBlocked}
                              title={
                                removeBlocked
                                  ? t('accounts.agy.removeActiveTooltip')
                                  : t('accounts.action.remove')
                              }
                              aria-label={t('accounts.action.remove')}
                              onClick={() => setConfirmRemoveId(acc.id)}
                              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 disabled:opacity-35 disabled:cursor-not-allowed"
                            >
                              <Trash2 strokeWidth={1.5} className="size-3" />
                            </button>
                          </>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )
        })}

      </div>

      {/* Embedded Account Login / Reauthentication Terminal */}
      {activeLogin && (
        <div className="pt-1">
          <AccountLoginTerminal
            session={activeLogin}
            loginHint={loginHint}
            settings={settings}
            onSaved={async ({ accountLabel, switched }) => {
              pendingLogin.current = null
              setActiveLogin(null)
              toast.push({
                kind: 'success',
                title: t(switched ? 'accounts.toast.added' : 'accounts.toast.savedCurrent', {
                  account: accountLabel || agentName(provider)
                }),
                description: switched ? t('accounts.toast.switchedDesc') : undefined
              })
              await onAccountsChanged?.()
            }}
            onCancelled={() => {
              pendingLogin.current = null
              setActiveLogin(null)
            }}
          />
        </div>
      )}
    </div>
  )
}

// ─── Compact Account Switcher inside StatusBar QuotaPopover ───────────────

export interface QuotaAccountSwitcherProps {
  provider: AgentProvider
  snapshot: ProviderAccountsSnapshot | null | undefined
  accountLabel?: string | null
  displayMode: QuotaDisplayMode
  switching: boolean
  onSelectAccount: (provider: AgentProvider, accountId: string) => Promise<void>
  onOpenManageAccounts: () => void
}

export function QuotaAccountSwitcher({
  provider,
  snapshot,
  accountLabel,
  displayMode,
  switching,
  onSelectAccount,
  onOpenManageAccounts
}: QuotaAccountSwitcherProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [pendingKey, setPendingKey] = useState<string | null>(null)

  if (!snapshot) return null

  const rows = accountRows(provider, snapshot, t('accounts.localCli')).map((acc) => ({
    accountId: acc.id,
    label: acc.label,
    subLabel: acc.email && acc.email !== acc.label ? acc.email : acc.workspaceLabel || acc.secondaryLabel || acc.planType,
    title: [acc.label, acc.secondaryLabel || acc.planType].filter(Boolean).join(' · '),
    active: acc.active,
    disabled: acc.needsSignIn,
    quotaText: formatMiniQuota(acc.quota, displayMode),
    quotaTone: miniQuotaToneClass(acc.quota)
  }))

  const handleClick = async (row: (typeof rows)[number]) => {
    if (row.active || row.disabled || switching || pendingKey !== null) return
    setPendingKey(row.accountId)
    try {
      await onSelectAccount(provider, row.accountId)
    } finally {
      setPendingKey(null)
    }
  }

  if (rows.length <= 1) {
    const onlyLabel = accountLabel || rows[0]?.label
    return (
      <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3 text-caption">
        <span title={onlyLabel} className="inline-flex min-w-0 items-center gap-1.5 text-[var(--ink-secondary)]">
          <Users strokeWidth={1.5} className="size-3.5 shrink-0" />
          <span className="truncate">
            {onlyLabel ||
              t(provider === 'codex' ? 'settings.providers.status.notSignedIn' : 'accounts.popover.noSavedAccounts')}
          </span>
        </span>
        <button
          type="button"
          onClick={onOpenManageAccounts}
          className="studio-action -me-2 shrink-0"
        >
          <Plus strokeWidth={1.5} className="size-3" />
          <span>{t('accounts.popover.addOrManage')}</span>
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-1.5 border-t border-[var(--border-hairline)] pt-2.5">
      <div className="flex items-center justify-between gap-2 text-caption">
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
          <Users strokeWidth={1.6} className="size-3.5" />
          <span>{t('accounts.popover.switchTitle')}</span>
        </span>
        <button
          type="button"
          onClick={onOpenManageAccounts}
          className="studio-action -me-2"
        >
          {t('accounts.popover.manageBtn')}
        </button>
      </div>

      <div className="-mx-2 space-y-0.5">
        {rows.map((row) => {
          const isRowBusy = pendingKey === row.accountId
          return (
            <button
              key={row.accountId}
              type="button"
              title={row.title}
              aria-pressed={row.active}
              disabled={row.disabled || switching || pendingKey !== null}
              onClick={() => void handleClick(row)}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-start text-caption transition-colors ${
                row.active
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                  : 'text-[var(--ink-secondary)] enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--ink-primary)]'
              } disabled:opacity-65`}
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 font-medium">
                  <span className="truncate">{row.label}</span>
                  {isRowBusy ? (
                    <Loader2 strokeWidth={2} className="size-3.5 shrink-0 animate-spin" />
                  ) : row.active ? (
                    <Check aria-label={t('accounts.badge.active')} strokeWidth={2.5} className="size-3.5 shrink-0 text-[var(--accent)]" />
                  ) : null}
                </span>
                {row.subLabel && (
                  <span className="block truncate text-micro text-[var(--ink-muted)]">
                    {row.subLabel}
                  </span>
                )}
              </span>

              {row.disabled ? (
                <span className="shrink-0 text-micro">{t('accounts.badge.needsSignIn')}</span>
              ) : row.quotaText && (
                <span className={`shrink-0 tabular-nums ${row.quotaTone}`}>
                  {row.quotaText}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
