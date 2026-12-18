import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Building2,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import type {
  AppSettings,
  CodeFontPreference,
  TboatAppInfo,
  TboatAuthState,
  TboatConnectorStatus,
  TboatDesktopUpdateStatus,
  TboatStorageStats,
  TerminalCursorStyle,
  TerminalThemePreference,
  UpdateAppSettingsPatch
} from '../../../shared/types'
import { useI18n } from '../../i18n'
import {
  getCodeFontOptions,
  getTerminalThemePreset,
  resolveTerminalFontFamily,
  TERMINAL_THEME_PRESETS
} from '../../lib/studioPresets'
import { copyText, formatBytes } from '../../lib/utils'
import {
  StudioGroupCard,
  StudioSectionHeader,
  StudioSegmented,
  StudioSelect,
  StudioSettingRow,
  StudioSwitch
} from '../StudioControls'
import { useToast } from '../Toast'

const PRESET_SHELLS = new Set(['', '/bin/zsh', '/bin/bash'])

export function TerminalTab({
  settings,
  onUpdateSettings
}: {
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const isCustomSaved = Boolean(
    settings.terminalShell && !PRESET_SHELLS.has(settings.terminalShell)
  )
  const [customMode, setCustomMode] = useState(isCustomSaved)
  const [customShellDraft, setCustomShellDraft] = useState(settings.terminalShell || '')

  useEffect(() => {
    const custom = Boolean(settings.terminalShell && !PRESET_SHELLS.has(settings.terminalShell))
    setCustomMode(custom)
    setCustomShellDraft(settings.terminalShell || '')
  }, [settings.terminalShell])

  const selectValue = customMode ? '__custom__' : settings.terminalShell || ''
  const activePreset = getTerminalThemePreset(settings.terminalTheme)
  const termFontStack = resolveTerminalFontFamily(settings.terminalFontFamily)
  const codeFontOptions = getCodeFontOptions()

  const fontSizeOptions = useMemo(
    () =>
      (['11', '12', '13', '14', '15', '16'] as const).map((sz) => ({
        value: sz,
        label: `${sz}`
      })),
    []
  )

  const scrollbackOptions = useMemo(
    () =>
      (['1000', '2000', '5000', '10000'] as const).map((n) => ({
        value: n,
        label: n === '10000' ? '10k' : `${Number(n) / 1000}k`
      })),
    []
  )

  const currentScrollbackKey = String(
    [1000, 2000, 5000, 10000].reduce((best, cand) =>
      Math.abs(cand - (settings.terminalScrollback || 2000)) <
      Math.abs(best - (settings.terminalScrollback || 2000))
        ? cand
        : best
    )
  )

  const currentFontSizeKey = String(
    Math.min(16, Math.max(11, Math.round(settings.terminalFontSize || 12)))
  )

  return (
    <div>
      <StudioSectionHeader title={t('settings.terminal.sectionShell')} />
      <StudioGroupCard>
        <div className="px-4 py-3.5">
          <div className="flex items-center justify-between gap-5">
            <div className="min-w-0 flex-1">
              <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                {t('settings.terminal.shell.title')}
              </div>
              <div className="mt-0.5 text-caption leading-relaxed text-[var(--ink-muted)]">
                {t('settings.terminal.shell.desc')}
              </div>
            </div>
            <StudioSelect
              className="w-[196px] shrink-0"
              value={selectValue}
              options={[
                {
                  value: '',
                  label: t('settings.terminal.shell.systemLabel'),
                  description: t('settings.terminal.shell.systemDesc')
                },
                {
                  value: '/bin/zsh',
                  label: '/bin/zsh',
                  description: t('settings.terminal.shell.zshDesc')
                },
                {
                  value: '/bin/bash',
                  label: '/bin/bash',
                  description: t('settings.terminal.shell.bashDesc')
                },
                {
                  value: '__custom__',
                  label: t('settings.terminal.shell.customLabel'),
                  description: t('settings.terminal.shell.customDesc')
                }
              ]}
              onChange={(val) => {
                if (val === '__custom__') {
                  setCustomMode(true)
                } else {
                  setCustomMode(false)
                  setCustomShellDraft(val)
                  void onUpdateSettings({ terminalShell: val })
                }
              }}
            />
          </div>

          {customMode && (
            <div className="mt-2.5 flex items-center gap-1.5">
              <input
                value={customShellDraft}
                onChange={(e) => setCustomShellDraft(e.target.value)}
                placeholder={t('settings.terminal.shell.customPlaceholder')}
                className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--brand)]/45 focus:outline-none"
              />
              <button
                type="button"
                onClick={async () => {
                  const trimmed = customShellDraft.trim()
                  await onUpdateSettings({ terminalShell: trimmed })
                  toast.push({
                    kind: 'success',
                    title: trimmed
                      ? t('settings.terminal.shell.toastSet', { shell: trimmed })
                      : t('settings.terminal.shell.toastReset')
                  })
                }}
                className="h-8 shrink-0 rounded-lg bg-[var(--accent)] px-3 text-caption font-medium text-[var(--accent-fg)] transition hover:opacity-90"
              >
                {t('settings.terminal.shell.applyBtn')}
              </button>
            </div>
          )}
        </div>

        {/* Dark Studio Swatches + Live Preview */}
        <div className="space-y-3 px-4 py-4">
          <div>
            <div className="text-body-sm font-medium text-[var(--ink-primary)]">
              {t('settings.terminal.theme.title')}
            </div>
            <div className="mt-0.5 text-caption text-[var(--ink-muted)]">
              {t('settings.terminal.theme.desc')}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5">
            {(Object.keys(TERMINAL_THEME_PRESETS) as TerminalThemePreference[]).map((key) => {
              const preset = TERMINAL_THEME_PRESETS[key]
              const active = settings.terminalTheme === key
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => void onUpdateSettings({ terminalTheme: key })}
                  className={`flex flex-col rounded-xl border p-2.5 text-left transition ${
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                      : 'border-[var(--border-hairline)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div
                    className="flex h-9 w-full items-center gap-1.5 rounded-lg border border-white/10 px-2.5 font-mono text-micro"
                    style={{
                      backgroundColor: preset.surfaceBg,
                      color: preset.xterm.foreground
                    }}
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: preset.accentDot }}
                    />
                    <span style={{ color: preset.xterm.green }}>~</span>
                    <span style={{ color: preset.xterm.cyan }}>git</span>
                    <span className="truncate opacity-80">status</span>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-1">
                    <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                      {preset.label}
                    </span>
                    {active && <Check strokeWidth={1.5} className="size-3 shrink-0 text-[var(--accent-ink)]" />}
                  </div>
                  <span className="text-micro text-[var(--ink-muted)]">{preset.subtitle}</span>
                </button>
              )
            })}
          </div>

          {/* Live Mini Terminal Prompt Preview */}
          <div
            className="overflow-hidden rounded-[10px] border border-[var(--border-hairline)] px-3.5 py-2.5 leading-relaxed"
            style={{
              backgroundColor: activePreset.surfaceBg,
              color: activePreset.xterm.foreground,
              fontFamily: termFontStack,
              fontSize: `${Math.min(16, Math.max(11, settings.terminalFontSize || 12))}px`
            }}
          >
            <div className="flex items-center gap-1.5 whitespace-nowrap">
              <span style={{ color: activePreset.xterm.green }}>➜</span>
              <span style={{ color: activePreset.xterm.cyan }}>~/workspace/tboat</span>
              <span style={{ color: activePreset.xterm.blue }}>git:(main)</span>
              <span>npm run typecheck</span>
              <span
                aria-hidden="true"
                className={settings.terminalCursorBlink ? 'animate-pulse' : ''}
                style={{
                  display: 'inline-block',
                  backgroundColor:
                    settings.terminalCursorStyle === 'underline'
                      ? 'transparent'
                      : activePreset.xterm.cursor,
                  borderBottom:
                    settings.terminalCursorStyle === 'underline'
                      ? `2px solid ${activePreset.xterm.cursor}`
                      : undefined,
                  width: settings.terminalCursorStyle === 'bar' ? '2px' : '7px',
                  height: '1.15em',
                  verticalAlign: 'text-bottom'
                }}
              />
            </div>
            <div className="mt-0.5 opacity-80" style={{ color: activePreset.xterm.brightGreen }}>
              ✓ 5 workspaces compiled cleanly in 1.2s
            </div>
          </div>
        </div>
      </StudioGroupCard>

      <StudioSectionHeader title={t('settings.terminal.sectionBehavior')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.terminal.fontSize.title')}
          description={t('settings.terminal.fontSize.desc')}
          control={
            <StudioSegmented
              value={currentFontSizeKey}
              options={fontSizeOptions}
              onChange={(v) => void onUpdateSettings({ terminalFontSize: Number(v) })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.terminal.fontFamily.title')}
          description={t('settings.terminal.fontFamily.desc')}
          control={
            <StudioSelect<CodeFontPreference>
              className="w-[192px]"
              value={settings.terminalFontFamily}
              options={codeFontOptions.map((f) => ({
                value: f.value,
                label: f.label,
                description: f.description
              }))}
              onChange={(terminalFontFamily) => void onUpdateSettings({ terminalFontFamily })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.terminal.cursorStyle.title')}
          description={t('settings.terminal.cursorStyle.desc')}
          control={
            <StudioSegmented<TerminalCursorStyle>
              value={settings.terminalCursorStyle}
              options={[
                { value: 'block', label: t('settings.terminal.cursorStyle.block') },
                { value: 'bar', label: t('settings.terminal.cursorStyle.bar') },
                { value: 'underline', label: t('settings.terminal.cursorStyle.underline') }
              ]}
              onChange={(terminalCursorStyle) => void onUpdateSettings({ terminalCursorStyle })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.terminal.cursorBlink.title')}
          description={t('settings.terminal.cursorBlink.desc')}
          control={
            <StudioSwitch
              checked={settings.terminalCursorBlink}
              ariaLabel={t('settings.terminal.cursorBlink.title')}
              onChange={(terminalCursorBlink) => void onUpdateSettings({ terminalCursorBlink })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.terminal.scrollback.title')}
          description={t('settings.terminal.scrollback.desc')}
          control={
            <StudioSegmented
              value={currentScrollbackKey}
              options={scrollbackOptions}
              onChange={(v) => void onUpdateSettings({ terminalScrollback: Number(v) })}
            />
          }
        />

        <StudioSettingRow
          title={t('settings.terminal.copyOnSelect.title')}
          description={t('settings.terminal.copyOnSelect.desc')}
          control={
            <StudioSwitch
              checked={settings.terminalCopyOnSelect}
              ariaLabel={t('settings.terminal.copyOnSelect.title')}
              onChange={(terminalCopyOnSelect) => void onUpdateSettings({ terminalCopyOnSelect })}
            />
          }
        />
      </StudioGroupCard>
    </div>
  )
}

export function ShortcutsTab({ settings }: { settings: AppSettings }): React.JSX.Element {
  const { t } = useI18n()
  const sendLabel = settings.sendKey === 'cmd_enter' ? '⌘ Enter' : 'Enter'
  const newlineLabel = settings.sendKey === 'cmd_enter' ? 'Enter' : 'Shift + Enter'

  const groups: Array<{ id: string; title: string; items: Array<{ keys: string; desc: string }> }> =
    [
      {
        id: 'navigation',
        title: t('settings.shortcuts.group.navigation'),
        items: [
          { keys: '⌘ N', desc: t('settings.shortcuts.nav.newChat') },
          { keys: '⌘ K', desc: t('settings.shortcuts.nav.commandPalette') },
          { keys: '⌘ B', desc: t('settings.shortcuts.nav.toggleSidebar') },
          { keys: '⌘ ,', desc: t('settings.shortcuts.nav.preferences') }
        ]
      },
      {
        id: 'chat',
        title: t('settings.shortcuts.group.chat'),
        items: [
          { keys: sendLabel, desc: t('settings.shortcuts.chat.send') },
          { keys: newlineLabel, desc: t('settings.shortcuts.chat.newline') },
          { keys: '/', desc: t('settings.shortcuts.chat.slash') },
          { keys: '$', desc: t('settings.shortcuts.chat.dollar') },
          { keys: '@', desc: t('settings.shortcuts.chat.at') },
          { keys: '⌘ V', desc: t('settings.shortcuts.chat.pasteImage') }
        ]
      },
      {
        id: 'panels',
        title: t('settings.shortcuts.group.panels'),
        items: [
          { keys: '⌘ J', desc: t('settings.shortcuts.panels.toggleInspector') },
          { keys: '↑ / ↓', desc: t('settings.shortcuts.panels.moveFocus') },
          { keys: 'Tab / Enter', desc: t('settings.shortcuts.panels.confirm') },
          { keys: 'Esc', desc: t('settings.shortcuts.panels.escape') }
        ]
      }
    ]

  return (
    <div>
      {groups.map((grp) => (
        <div key={grp.id}>
          <StudioSectionHeader title={grp.title} />
          <StudioGroupCard>
            {grp.items.map((item) => (
              <div
                key={`${grp.id}-${item.keys}`}
                className="flex items-center justify-between gap-4 px-4 py-2.5 text-caption"
              >
                <span className="text-[var(--ink-secondary)]">{item.desc}</span>
                <kbd className="studio-kbd shrink-0">{item.keys}</kbd>
              </div>
            ))}
          </StudioGroupCard>
        </div>
      ))}
    </div>
  )
}

export function SystemTab({
  settings,
  authState,
  connectorStatus,
  desktopUpdateStatus,
  onUpdateSettings,
  onCheckForUpdates,
  onOpenEnterpriseModal,
  onResetSettings
}: {
  settings: AppSettings
  authState: TboatAuthState | null
  connectorStatus: TboatConnectorStatus | null
  desktopUpdateStatus?: TboatDesktopUpdateStatus | null
  onUpdateSettings?: (patch: UpdateAppSettingsPatch) => Promise<void>
  onCheckForUpdates?: () => Promise<TboatDesktopUpdateStatus | null>
  onOpenEnterpriseModal: () => void
  onResetSettings: () => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [stats, setStats] = useState<TboatStorageStats | null>(null)
  const [appInfo, setAppInfo] = useState<TboatAppInfo | null>(null)
  const [loadingStats, setLoadingStats] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [localUpdateStatus, setLocalUpdateStatus] = useState<TboatDesktopUpdateStatus | null>(
    desktopUpdateStatus ?? null
  )

  useEffect(() => {
    if (desktopUpdateStatus !== undefined) {
      setLocalUpdateStatus(desktopUpdateStatus)
    }
  }, [desktopUpdateStatus])

  const effectiveUpdateStatus = desktopUpdateStatus ?? localUpdateStatus
  const updateCheckEnabled = settings.updateCheckEnabled !== false

  const handleToggleUpdateCheck = async (enabled: boolean) => {
    if (window.tboat?.updates?.setUpdateSettings) {
      await window.tboat.updates.setUpdateSettings({ updateCheckEnabled: enabled })
      const latest = await window.tboat.updates.getStatus().catch(() => null)
      if (latest) setLocalUpdateStatus(latest)
    } else if (onUpdateSettings) {
      await onUpdateSettings({ updateCheckEnabled: enabled })
    }
  }

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true)
    try {
      const res = onCheckForUpdates
        ? await onCheckForUpdates()
        : await window.tboat?.updates?.checkForUpdates?.({ force: true }).catch(() => null)
      if (res) {
        setLocalUpdateStatus(res)
      }
    } finally {
      setCheckingUpdates(false)
    }
  }

  const loadDiagnostics = useCallback(async () => {
    setLoadingStats(true)
    try {
      const [st, info] = await Promise.all([
        window.tboat?.app?.getStorageStats?.().catch(() => null),
        window.tboat?.app?.getInfo?.().catch(() => null)
      ])
      if (st) setStats(st)
      if (info) setAppInfo(info)
    } finally {
      setLoadingStats(false)
    }
  }, [])

  useEffect(() => {
    void loadDiagnostics()
  }, [loadDiagnostics])

  const activeTeam = useMemo(() => {
    if (!authState?.authenticated) return null
    return (
      authState.teams.find((team) => team.id === authState.activeTeamId) ||
      authState.teams[0] ||
      null
    )
  }, [authState])

  const handleClearCache = async (): Promise<void> => {
    if (!window.tboat?.app?.clearAttachmentCache) return
    setClearingCache(true)
    try {
      const res = await window.tboat.app.clearAttachmentCache()
      if (res.ok) {
        toast.push({
          kind: 'success',
          title:
            res.removedCount > 0
              ? t('settings.system.toast.clearedCache', {
                  count: res.removedCount,
                  bytes: formatBytes(res.freedBytes)
                })
              : t('settings.system.toast.cacheEmpty')
        })
        await loadDiagnostics()
      }
    } finally {
      setClearingCache(false)
    }
  }

  const handleExportJson = async (): Promise<void> => {
    const ok = await copyText(JSON.stringify(settings, null, 2))
    if (ok) {
      toast.push({ kind: 'success', title: t('settings.system.toast.exportedJson') })
    }
  }

  const handleConfirmReset = async (): Promise<void> => {
    setResetting(true)
    try {
      await onResetSettings()
      setConfirmReset(false)
      toast.push({ kind: 'success', title: t('settings.system.toast.resetDefaults') })
    } finally {
      setResetting(false)
    }
  }

  const isSignedIn = Boolean(authState?.authenticated)

  return (
    <div>
      {/* 1. Enterprise & Connector */}
      <StudioSectionHeader title={t('settings.system.sectionEnterprise')} />
      <StudioGroupCard>
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span
                className={`size-2 shrink-0 rounded-full ${
                  isSignedIn && connectorStatus?.connected
                    ? 'bg-emerald-500'
                    : isSignedIn
                      ? 'bg-amber-500'
                      : 'bg-[var(--ink-muted)]/55'
                }`}
              />
              <span className="truncate text-body-sm font-medium text-[var(--ink-primary)]">
                {isSignedIn
                  ? `${activeTeam?.name || t('settings.system.enterprise.fallbackName')} · ${authState?.user?.displayName || authState?.user?.email || ''}`
                  : t('settings.system.enterprise.standaloneTitle')}
              </span>
            </div>
            <div className="mt-0.5 truncate pl-4 font-mono text-micro text-[var(--ink-muted)]">
              {isSignedIn
                ? `${authState?.serverUrl || ''} · ${connectorStatus?.connected ? t('settings.system.enterprise.connectorOnline') : t('settings.system.enterprise.connectorWaiting')}`
                : t('settings.system.enterprise.standaloneDesc')}
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenEnterpriseModal}
            className={isSignedIn ? 'studio-action shrink-0' : 'studio-action studio-action-accent shrink-0'}
          >
            <Building2 strokeWidth={1.5} className="size-3.5" />
            <span>
              {isSignedIn
                ? t('settings.system.enterprise.manageBtn')
                : t('settings.system.enterprise.signInBtn')}
            </span>
          </button>
        </div>
      </StudioGroupCard>

      {/* 2. Local Data & Storage */}
      <StudioSectionHeader title={t('settings.system.sectionStorage')} />
      <div className="space-y-2.5">
        <div className="grid grid-cols-4 divide-x divide-[var(--border-hairline)] py-2">
          {[
            {
              id: 'chats',
              label: t('settings.system.stats.chats'),
              value: stats ? String(stats.sessionCount) : '—'
            },
            {
              id: 'messages',
              label: t('settings.system.stats.messages'),
              value: stats ? String(stats.messageCount) : '—'
            },
            {
              id: 'projects',
              label: t('settings.system.stats.projects'),
              value: stats ? String(stats.projectCount) : '—'
            },
            {
              id: 'disk',
              label: t('settings.system.stats.diskUsage'),
              value: stats ? formatBytes(stats.totalBytes) : '—'
            }
          ].map((cell) => (
            <div key={cell.id} className="min-w-0 px-3.5 text-left first:pl-0">
              <div className="text-micro text-[var(--ink-muted)]">{cell.label}</div>
              <div className="mt-1 font-mono text-title-sm font-semibold tabular-nums text-[var(--ink-primary)]">
                {cell.value}
              </div>
            </div>
          ))}
        </div>

        <StudioGroupCard>
          {/* Active Isolated Workspace Path */}
          <div className="flex items-center justify-between gap-2 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-micro text-[var(--ink-muted)]">
                {t('settings.system.storage.dataDir')}
              </div>
              <div className="mt-0.5 truncate font-mono text-caption text-[var(--ink-secondary)]">
                {stats?.activeWorkspaceRoot || stats?.userDataPath || appInfo?.userDataPath || '~/.tboat-desktop/workspaces'}
              </div>
              {(stats?.codexHomeDir || appInfo?.codexHomeDir) && (
                <div className="mt-1 truncate font-mono text-micro text-[var(--ink-muted)]">
                  {t('settings.system.storage.agentRuntimeDir')}: {stats?.codexHomeDir || appInfo?.codexHomeDir}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={async () => {
                  const p = stats?.activeWorkspaceRoot || stats?.userDataPath || appInfo?.userDataPath
                  if (p && (await copyText(p))) {
                    setCopiedPath(true)
                    window.setTimeout(() => setCopiedPath(false), 1500)
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {copiedPath ? (
                  <Check strokeWidth={1.5} className="size-3 text-emerald-500" />
                ) : (
                  <Copy strokeWidth={1.5} className="size-3" />
                )}
                <span>{copiedPath ? t('common.copied') : t('common.copy')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const p = stats?.activeWorkspaceRoot || stats?.userDataPath || appInfo?.userDataPath
                  if (p) void window.tboat?.workspace?.openInFinder(p)
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <FolderOpen strokeWidth={1.5} className="size-3" />
                <span>{t('settings.system.storage.revealFinder')}</span>
              </button>
              <button
                type="button"
                disabled={loadingStats}
                onClick={() => void loadDiagnostics()}
                title={t('settings.system.storage.refreshTitle')}
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <RefreshCw strokeWidth={1.5} className={`size-3.5 ${loadingStats ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Maintenance Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
                className="studio-action"
              >
                <Trash2 strokeWidth={1.5} className="size-3.5" />
                <span>
                  {t('settings.system.storage.clearCacheBtn')}
                  {stats && stats.attachmentCount > 0
                    ? ` (${stats.attachmentCount} · ${formatBytes(stats.attachmentBytes)})`
                    : ''}
                </span>
              </button>

              <button
                type="button"
                onClick={() => void handleExportJson()}
                className="studio-action"
              >
                <Download strokeWidth={1.5} className="size-3.5" />
                <span>{t('settings.system.storage.exportJsonBtn')}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {confirmReset ? (
                <>
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    className="rounded-lg px-2.5 py-1.5 text-caption text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {t('settings.system.storage.cancelBtn')}
                  </button>
                  <button
                    type="button"
                    disabled={resetting}
                    onClick={() => void handleConfirmReset()}
                    className="inline-flex h-8 items-center gap-1 rounded-lg bg-rose-600 px-3 text-caption font-medium text-white transition hover:bg-rose-700 disabled:opacity-50"
                  >
                    <RotateCcw strokeWidth={1.5} className="size-3" />
                    <span>
                      {resetting
                        ? t('settings.system.storage.resettingBtn')
                        : t('settings.system.storage.confirmResetBtn')}
                    </span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmReset(true)}
                  className="studio-action studio-action-danger"
                >
                  <RotateCcw strokeWidth={1.5} className="size-3.5" />
                  <span>{t('settings.system.storage.resetBtn')}</span>
                </button>
              )}
            </div>
          </div>
        </StudioGroupCard>
      </div>

      {/* 3. Updates (Static Manifest, Opt-Out, Zero Telemetry) */}
      <StudioSectionHeader title={t('settings.system.sectionUpdates')} />
      <StudioGroupCard>
        <StudioSettingRow
          title={t('settings.system.updates.autoCheckTitle')}
          description={t('settings.system.updates.autoCheckDesc')}
          control={
            <StudioSwitch
              checked={updateCheckEnabled}
              ariaLabel={t('settings.system.updates.autoCheckTitle')}
              onChange={(checked) => void handleToggleUpdateCheck(checked)}
            />
          }
        />

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-caption">
          <div className="min-w-0 flex-1 space-y-1">
            {!updateCheckEnabled ? (
              <div className="text-[var(--ink-muted)]">
                {t('settings.system.updates.disabled')}
              </div>
            ) : effectiveUpdateStatus?.status === 'ok' && effectiveUpdateStatus.updateAvailable && effectiveUpdateStatus.latestVersion ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                  <span className="size-1.5 rounded-full bg-emerald-500" />
                  {t('settings.system.updates.available', {
                    latestVersion: effectiveUpdateStatus.latestVersion
                  })}
                </span>
                {effectiveUpdateStatus.securityAdvisory && (
                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-micro font-medium text-amber-700 dark:text-amber-300">
                    {t('settings.system.updates.securityAdvisory')}
                  </span>
                )}
              </div>
            ) : effectiveUpdateStatus?.status === 'ok' ? (
              <div className="text-[var(--ink-secondary)]">
                {t('settings.system.updates.upToDate', {
                  version: effectiveUpdateStatus.currentVersion || appInfo?.version || '0.1.0'
                })}
              </div>
            ) : effectiveUpdateStatus?.checkedAt ? (
              <div className="text-[var(--ink-muted)]">
                {t('settings.system.updates.offline')}
              </div>
            ) : (
              <div className="text-[var(--ink-muted)]">
                TBoat Desktop v{appInfo?.version || '0.1.0'}
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {effectiveUpdateStatus?.updateAvailable && effectiveUpdateStatus.releaseNotesUrl && (
              <button
                type="button"
                onClick={() => void window.tboat?.app?.openExternal(effectiveUpdateStatus.releaseNotesUrl!)}
                className="studio-action"
              >
                <ExternalLink strokeWidth={1.5} className="size-3" />
                <span>{t('settings.system.updates.releaseNotes')}</span>
              </button>
            )}
            {effectiveUpdateStatus?.updateAvailable && effectiveUpdateStatus.downloadUrl && (
              <button
                type="button"
                onClick={() => void window.tboat?.app?.openExternal(effectiveUpdateStatus.downloadUrl!)}
                className="studio-action studio-action-accent"
              >
                <Download strokeWidth={1.5} className="size-3" />
                <span>{t('settings.system.updates.download')}</span>
              </button>
            )}
            <button
              type="button"
              disabled={checkingUpdates || !updateCheckEnabled}
              onClick={() => void handleCheckUpdates()}
              className="studio-action disabled:opacity-50"
            >
              <RefreshCw strokeWidth={1.5} className={`size-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
              <span>
                {checkingUpdates
                  ? t('settings.system.updates.checkingBtn')
                  : t('settings.system.updates.checkBtn')}
              </span>
            </button>
          </div>
        </div>
      </StudioGroupCard>

      {/* 4. About & Diagnostics */}
      <StudioSectionHeader title={t('settings.system.sectionAbout')} />
      <StudioGroupCard>
        <div className="space-y-2.5 px-4 py-3.5 text-caption">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-[var(--ink-primary)]">
              TBoat Desktop{' '}
              <span className="font-mono tabular-nums text-[var(--ink-muted)]">
                v{appInfo?.version || '0.1.0'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-micro tabular-nums text-[var(--ink-muted)]">
              <span>Electron {appInfo?.electronVersion || '—'}</span>
              <span>·</span>
              <span>Node {appInfo?.nodeVersion || '—'}</span>
              <span>·</span>
              <span>{appInfo?.platform || 'darwin'}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {[
              t('settings.system.about.badgeZeroKeys'),
              t('settings.system.about.badgeLocalSubs'),
              t('settings.system.about.badgeIsolatedDir')
            ].map((badge) => (
              <span
                key={badge}
                className="studio-meta text-[var(--ink-secondary)]"
              >
                <ShieldCheck strokeWidth={1.5} className="size-3 text-emerald-500" />
                <span>{badge}</span>
              </span>
            ))}
            {appInfo?.hostname && (
              <span className="studio-meta font-mono">
                <ExternalLink strokeWidth={1.5} className="size-2.5" />
                {appInfo.hostname}
              </span>
            )}
          </div>
        </div>
      </StudioGroupCard>
    </div>
  )
}
