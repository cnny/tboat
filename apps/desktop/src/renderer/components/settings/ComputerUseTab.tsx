import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  Check,
  ExternalLink,
  Info,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react'
import type {
  AppSettings,
  ComputerCapabilitiesSummary,
  ComputerHelperState,
  ComputerPermissionPane,
  ComputerStatusSnapshot,
  ComputerTestConnectionResult,
  UpdateAppSettingsPatch
} from '../../../shared/types'
import { useI18n } from '../../i18n'
import type { SettingsKey } from '../../i18n/locales/settings'
import {
  StudioGroupCard,
  StudioSectionHeader,
  StudioSettingRow,
  StudioSwitch
} from '../StudioControls'
import { useToast } from '../Toast'

const HELPER_APP_NAME = 'TBoat Computer Use'
const FOCUS_REFRESH_COOLDOWN_MS = 1000
const FOCUS_REFRESH_DEBOUNCE_MS = 250

const HELPER_STATE_META: Record<
  ComputerHelperState,
  { labelKey: SettingsKey; pillClass: string; dotClass: string }
> = {
  unsupported: {
    labelKey: 'settings.computer.state.unsupported',
    pillClass:
      'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]',
    dotClass: 'bg-[var(--ink-muted)]/55'
  },
  running: {
    labelKey: 'settings.computer.state.running',
    pillClass:
      'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    dotClass: 'bg-emerald-500'
  },
  idle: {
    labelKey: 'settings.computer.state.idle',
    pillClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    dotClass: 'bg-sky-500'
  },
  starting: {
    labelKey: 'settings.computer.state.starting',
    pillClass: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    dotClass: 'bg-amber-500 animate-pulse motion-reduce:animate-none'
  },
  disabled: {
    labelKey: 'settings.computer.state.disabled',
    pillClass:
      'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]',
    dotClass: 'bg-[var(--ink-muted)]/55'
  },
  unavailable: {
    labelKey: 'settings.computer.state.unavailable',
    pillClass: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    dotClass: 'bg-amber-500'
  },
  error: {
    labelKey: 'settings.computer.state.error',
    pillClass: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    dotClass: 'bg-rose-500'
  }
}

function PermissionStatusBadge({
  granted,
  loading
}: {
  granted: boolean | null
  loading: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  if (granted === null) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-0.5 text-micro font-medium text-[var(--ink-muted)]">
        {loading && <Loader2 strokeWidth={1.6} className="size-2.5 animate-spin" />}
        <span>
          {loading
            ? t('settings.computer.permissions.checking')
            : t('settings.computer.permissions.unknown')}
        </span>
      </span>
    )
  }
  if (granted) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-micro font-medium text-emerald-700 dark:text-emerald-300">
        <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
        <span>{t('settings.computer.permissions.granted')}</span>
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-micro font-medium text-amber-700 dark:text-amber-300">
      <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
      <span>{t('settings.computer.permissions.notGranted')}</span>
    </span>
  )
}

export function ComputerUseTab({
  isMac,
  settings,
  onUpdateSettings
}: {
  isMac: boolean
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()

  const [status, setStatus] = useState<ComputerStatusSnapshot | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [overlayToggling, setOverlayToggling] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ComputerTestConnectionResult | null>(null)
  const [openingPane, setOpeningPane] = useState<ComputerPermissionPane | null>(null)

  const mountedRef = useRef(true)
  const loadingRef = useRef(false)
  const statusSeqRef = useRef(0)
  const testSeqRef = useRef(0)
  const pendingRefreshRef = useRef<boolean | null>(null)
  const pendingResolversRef = useRef<Array<() => void>>([])
  const openingPaneRef = useRef<ComputerPermissionPane | null>(null)
  const focusTimerRef = useRef<number | null>(null)
  const lastRefreshAtRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
      for (const resolve of pendingResolversRef.current.splice(0)) {
        resolve()
      }
    }
  }, [])

  const loadStatus = useCallback(async (refresh = false): Promise<void> => {
    const api = window.tboat?.computer
    if (!api?.getStatus) return
    if (loadingRef.current) {
      pendingRefreshRef.current = pendingRefreshRef.current === true || refresh
      return new Promise<void>((resolve) => {
        pendingResolversRef.current.push(resolve)
      })
    }
    loadingRef.current = true
    setLoadingStatus(true)
    let nextRefresh: boolean | null = refresh
    let batchResolvers: Array<() => void> = []
    try {
      while (nextRefresh !== null && mountedRef.current) {
        const currentRefresh = nextRefresh
        nextRefresh = null
        pendingRefreshRef.current = null
        const seq = ++statusSeqRef.current
        if (currentRefresh) {
          lastRefreshAtRef.current = Date.now()
        }
        try {
          const next = await api.getStatus({ refresh: currentRefresh })
          if (mountedRef.current && next && seq === statusSeqRef.current) {
            setStatus(next)
          }
        } catch {
          // Keep last known snapshot if status IPC fails transiently
        }
        for (const resolve of batchResolvers) {
          resolve()
        }
        batchResolvers = []
        if (mountedRef.current && pendingRefreshRef.current !== null) {
          nextRefresh = pendingRefreshRef.current
          pendingRefreshRef.current = null
          batchResolvers = pendingResolversRef.current.splice(0)
        }
      }
    } finally {
      loadingRef.current = false
      for (const resolve of batchResolvers) {
        resolve()
      }
      for (const resolve of pendingResolversRef.current.splice(0)) {
        resolve()
      }
      if (mountedRef.current) {
        setLoadingStatus(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadStatus(true)
  }, [loadStatus])

  useEffect(() => {
    const unsub = window.tboat?.computer?.onStateChanged?.((snapshot) => {
      if (mountedRef.current && snapshot) {
        statusSeqRef.current += 1
        setStatus(snapshot)
      }
    })
    return () => {
      unsub?.()
    }
  }, [])

  useEffect(() => {
    const onFocus = (): void => {
      if (!mountedRef.current || openingPaneRef.current !== null) return
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
      }
      const elapsed = Date.now() - lastRefreshAtRef.current
      const delay =
        elapsed >= FOCUS_REFRESH_COOLDOWN_MS
          ? FOCUS_REFRESH_DEBOUNCE_MS
          : Math.max(FOCUS_REFRESH_DEBOUNCE_MS, FOCUS_REFRESH_COOLDOWN_MS - elapsed)
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null
        if (!mountedRef.current || openingPaneRef.current !== null) return
        void loadStatus(true)
      }, delay)
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
    }
  }, [loadStatus])

  const supported = status ? status.supported : isMac
  const helperUnavailable = Boolean(supported && status && !status.helperAvailable)
  const enabled = supported && (status ? status.enabled : Boolean(settings.computerUseEnabled))
  const overlayEnabled = settings.computerUseOverlayEnabled !== false

  useEffect(() => {
    if (!enabled) {
      testSeqRef.current += 1
      setTestResult(null)
    }
  }, [enabled])

  const helperState: ComputerHelperState = useMemo(() => {
    if (status) return status.helperState
    if (!supported) return 'unsupported'
    return enabled ? 'idle' : 'disabled'
  }, [status, supported, enabled])

  const stateMeta = HELPER_STATE_META[helperState] ?? HELPER_STATE_META.disabled

  const capabilityPills = useMemo(() => {
    const caps: ComputerCapabilitiesSummary | null = status?.capabilities ?? null
    const perms = status?.permissions ?? null
    const helperUsable = Boolean(supported && status?.helperAvailable)

    const resolveCap = (
      capFlag: boolean | undefined,
      permGranted: boolean | undefined
    ): boolean | null => {
      if (!supported || (status !== null && !status.helperAvailable)) return false
      if (permGranted === false) return false
      if (capFlag === false) return false
      if (capFlag === true && permGranted === true) return true
      return null
    }

    const accessibilityTreeActive: boolean | null =
      !supported || (status !== null && !status.helperAvailable)
        ? false
        : perms === null
          ? null
          : Boolean(helperUsable && perms.accessibility)

    return [
      {
        id: 'backgroundInput',
        label: t('settings.computer.cap.backgroundInput'),
        active: resolveCap(caps?.backgroundInput, perms?.accessibility)
      },
      {
        id: 'accessibilityTree',
        label: t('settings.computer.cap.accessibilityTree'),
        active: accessibilityTreeActive
      },
      {
        id: 'screenCaptureKit',
        label: t('settings.computer.cap.screenCaptureKit'),
        active: resolveCap(caps?.screenCaptureKit, perms?.screenRecording)
      },
      {
        id: 'remoteSpaces',
        label: t('settings.computer.cap.remoteSpaces'),
        active: resolveCap(caps?.remoteAccessibility, perms?.accessibility)
      }
    ]
  }, [status, supported, t])

  const effectiveTestPermissions = testResult?.permissions ?? status?.permissions ?? null

  const missingTestPermissions = useMemo(() => {
    if (!testResult?.ok) return []
    const missing: string[] = []
    if (!effectiveTestPermissions?.accessibility) {
      missing.push(t('settings.computer.permissions.accessibility.title'))
    }
    if (!effectiveTestPermissions?.screenRecording) {
      missing.push(t('settings.computer.permissions.screenRecording.title'))
    }
    return missing
  }, [testResult, effectiveTestPermissions, t])

  const testFullyReady = Boolean(testResult?.ok && missingTestPermissions.length === 0)
  const testPartial = Boolean(testResult?.ok && missingTestPermissions.length > 0)

  const activeTestCapabilitiesList = useMemo(() => {
    if (!testResult?.ok) return ''
    const caps = testResult.capabilities
    const perms = effectiveTestPermissions
    if (!caps || !perms) return ''
    const names: string[] = []
    if (caps.backgroundInput && perms.accessibility) {
      names.push(t('settings.computer.cap.backgroundInput'))
    }
    if (perms.accessibility) {
      names.push(t('settings.computer.cap.accessibilityTree'))
    }
    if (caps.screenCaptureKit && perms.screenRecording) {
      names.push(t('settings.computer.cap.screenCaptureKit'))
    }
    if (caps.remoteAccessibility && perms.accessibility) {
      names.push(t('settings.computer.cap.remoteSpaces'))
    }
    return names.join(' · ')
  }, [testResult, effectiveTestPermissions, t])

  const handleToggleEnabled = async (checked: boolean): Promise<void> => {
    if (!supported || helperUnavailable || toggling || testing) return
    setToggling(true)
    testSeqRef.current += 1
    if (!checked) {
      setTestResult(null)
    }
    try {
      await onUpdateSettings({ computerUseEnabled: checked })
      await loadStatus(true)
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('settings.computer.toggleFailed'),
        description: err instanceof Error ? err.message : undefined
      })
      await loadStatus(true)
    } finally {
      if (mountedRef.current) {
        setToggling(false)
      }
    }
  }

  const handleToggleOverlay = async (checked: boolean): Promise<void> => {
    if (!supported || !enabled || helperUnavailable || toggling || overlayToggling) return
    setOverlayToggling(true)
    try {
      await onUpdateSettings({ computerUseOverlayEnabled: checked })
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('settings.computer.toggleFailed'),
        description: err instanceof Error ? err.message : undefined
      })
    } finally {
      if (mountedRef.current) {
        setOverlayToggling(false)
      }
    }
  }

  const handleOpenPermissionSettings = async (pane: ComputerPermissionPane): Promise<void> => {
    const api = window.tboat?.computer
    if (!api?.openPermissionSettings || openingPaneRef.current !== null) return
    openingPaneRef.current = pane
    setOpeningPane(pane)
    try {
      const res = await api.openPermissionSettings(pane)
      if (res && !res.ok) {
        toast.push({
          kind: 'error',
          title: t('settings.computer.permissions.openFailed'),
          description: res.error
        })
      }
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('settings.computer.permissions.openFailed'),
        description: err instanceof Error ? err.message : undefined
      })
    } finally {
      openingPaneRef.current = null
      if (mountedRef.current) {
        setOpeningPane(null)
      }
    }
  }

  const handleTestConnection = async (): Promise<void> => {
    const api = window.tboat?.computer
    if (
      !api?.testConnection ||
      !supported ||
      !enabled ||
      !status?.helperAvailable ||
      toggling ||
      testing
    ) {
      return
    }
    const seq = ++testSeqRef.current
    setTesting(true)
    setTestResult(null)
    try {
      const res = await api.testConnection()
      if (!mountedRef.current || seq !== testSeqRef.current) return
      setTestResult(res)
      if (res.permissions || res.capabilities) {
        statusSeqRef.current += 1
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                permissions: res.permissions ?? prev.permissions,
                capabilities: res.capabilities ?? prev.capabilities
              }
            : prev
        )
      }
      await loadStatus(false)
    } catch (err) {
      if (mountedRef.current && seq === testSeqRef.current) {
        setTestResult({
          ok: false,
          latencyMs: 0,
          appCount: 0,
          permissions: status?.permissions ?? null,
          capabilities: status?.capabilities ?? null,
          error: err instanceof Error ? err.message : t('settings.computer.test.failedFallback')
        })
      }
    } finally {
      if (mountedRef.current) {
        setTesting(false)
      }
    }
  }

  const accessibilityGranted =
    status?.permissions != null ? status.permissions.accessibility : null
  const screenRecordingGranted =
    status?.permissions != null ? status.permissions.screenRecording : null

  const safetyItems = useMemo(
    () => [
      {
        id: 'background',
        icon: Layers,
        title: t('settings.computer.safety.background.title'),
        desc: t('settings.computer.safety.background.desc')
      },
      {
        id: 'passwords',
        icon: Lock,
        title: t('settings.computer.safety.passwords.title'),
        desc: t('settings.computer.safety.passwords.desc')
      },
      {
        id: 'shortcuts',
        icon: ShieldAlert,
        title: t('settings.computer.safety.shortcuts.title'),
        desc: t('settings.computer.safety.shortcuts.desc')
      },
      {
        id: 'approvals',
        icon: ShieldCheck,
        title: t('settings.computer.safety.approvals.title'),
        desc: t('settings.computer.safety.approvals.desc')
      }
    ],
    [t]
  )

  return (
    <div>
      {/* 1. Control & Helper Status */}
      <StudioSectionHeader
        title={t('settings.computer.sectionControl')}
        subtitle={t('settings.computer.sectionControlSubtitle')}
      />
      <StudioGroupCard>
        <StudioSettingRow
          align="start"
          title={t('settings.computer.enable.title')}
          description={
            <div className="space-y-2">
              <p>{t('settings.computer.enable.desc')}</p>
              {!supported && (
                <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-micro text-amber-700 dark:text-amber-300">
                  <AlertCircle strokeWidth={1.6} className="size-3.5 shrink-0" />
                  <span>{t('settings.computer.unsupportedNotice')}</span>
                </div>
              )}
              {helperUnavailable && (
                <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-micro text-amber-700 dark:text-amber-300">
                  <AlertCircle strokeWidth={1.6} className="size-3.5 shrink-0" />
                  <span>{t('settings.computer.helperMissing', { app: HELPER_APP_NAME })}</span>
                </div>
              )}
            </div>
          }
          control={
            <StudioSwitch
              checked={enabled}
              disabled={!supported || helperUnavailable || toggling || testing}
              ariaLabel={t('settings.computer.enable.title')}
              onChange={(checked) => void handleToggleEnabled(checked)}
            />
          }
        />

        <StudioSettingRow
          align="start"
          title={t('settings.computer.overlay.label')}
          description={t('settings.computer.overlay.desc')}
          control={
            <StudioSwitch
              checked={overlayEnabled}
              disabled={!supported || !enabled || helperUnavailable || toggling || overlayToggling}
              ariaLabel={t('settings.computer.overlay.label')}
              onChange={(checked) => void handleToggleOverlay(checked)}
            />
          }
        />

        {/* Helper Runtime Status & Capabilities */}
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-body-sm text-[var(--ink-primary)]">
              {t('settings.computer.status.title')}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {status?.helperPid && helperState === 'running' ? (
                <span className="font-mono text-micro tabular-nums text-[var(--ink-muted)]">
                  {t('settings.computer.status.pid', { pid: status.helperPid })}
                </span>
              ) : null}
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-micro font-medium ${stateMeta.pillClass}`}
              >
                <span className={`size-1.5 shrink-0 rounded-full ${stateMeta.dotClass}`} />
                <span>{t(stateMeta.labelKey)}</span>
              </span>
            </div>
          </div>

          {status?.lastError && (helperState === 'error' || helperState === 'unavailable') ? (
            <div className="flex items-start gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/8 px-2.5 py-1.5 text-caption text-rose-700 dark:text-rose-300">
              <AlertCircle strokeWidth={1.6} className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{status.lastError}</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-micro text-[var(--ink-muted)]">
              {t('settings.computer.status.capabilitiesLabel')}
            </span>
            {capabilityPills.map((cap) => (
              <span
                key={cap.id}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-micro ${
                  cap.active === true
                    ? 'border-[var(--border-control)] bg-[var(--bg-elevated)] text-[var(--ink-secondary)]'
                    : cap.active === false
                      ? 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 text-[var(--ink-muted)] opacity-60'
                      : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                }`}
              >
                {cap.active === true && (
                  <Check
                    strokeWidth={1.75}
                    className="size-2.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                  />
                )}
                <span>{cap.label}</span>
              </span>
            ))}
          </div>
        </div>
      </StudioGroupCard>

      {/* 2. macOS Permissions & Diagnostics */}
      {supported && (
        <>
          <StudioSectionHeader
            title={t('settings.computer.sectionPermissions')}
            subtitle={t('settings.computer.sectionPermissionsSubtitle')}
          />
          <StudioGroupCard>
            <StudioSettingRow
              align="start"
              title={
                <div className="flex flex-wrap items-center gap-2">
                  <span>{t('settings.computer.permissions.accessibility.title')}</span>
                  <PermissionStatusBadge
                    granted={accessibilityGranted}
                    loading={loadingStatus}
                  />
                </div>
              }
              description={t('settings.computer.permissions.accessibility.desc')}
              control={
                <button
                  type="button"
                  disabled={openingPane !== null}
                  onClick={() => void handleOpenPermissionSettings('accessibility')}
                  className="studio-action shrink-0"
                >
                  {openingPane === 'accessibility' ? (
                    <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                  ) : (
                    <ExternalLink strokeWidth={1.5} className="size-3" />
                  )}
                  <span>{t('settings.computer.permissions.openSettings')}</span>
                </button>
              }
            />

            <StudioSettingRow
              align="start"
              title={
                <div className="flex flex-wrap items-center gap-2">
                  <span>{t('settings.computer.permissions.screenRecording.title')}</span>
                  <PermissionStatusBadge
                    granted={screenRecordingGranted}
                    loading={loadingStatus}
                  />
                </div>
              }
              description={t('settings.computer.permissions.screenRecording.desc')}
              control={
                <button
                  type="button"
                  disabled={openingPane !== null}
                  onClick={() => void handleOpenPermissionSettings('screen_recording')}
                  className="studio-action shrink-0"
                >
                  {openingPane === 'screen_recording' ? (
                    <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                  ) : (
                    <ExternalLink strokeWidth={1.5} className="size-3" />
                  )}
                  <span>{t('settings.computer.permissions.openSettings')}</span>
                </button>
              }
            />

            {/* Guidance Callout */}
            <div className="px-4 py-3">
              <div className="flex items-start gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-3 py-2.5">
                <Info
                  strokeWidth={1.5}
                  className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]"
                />
                <div className="min-w-0 flex-1 space-y-1 text-caption leading-relaxed">
                  <div className="font-medium text-[var(--ink-primary)]">
                    {t('settings.computer.permissions.guidanceTitle', {
                      app: HELPER_APP_NAME
                    })}
                  </div>
                  <p className="text-[var(--ink-muted)]">
                    {t('settings.computer.permissions.guidanceBody', {
                      app: HELPER_APP_NAME
                    })}
                  </p>
                  {status?.permissions?.screenLocked ? (
                    <p className="text-amber-700 dark:text-amber-300">
                      {t('settings.computer.permissions.screenLocked')}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>

            {/* Footer Actions & Live Test Result */}
            <div className="space-y-2.5 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={loadingStatus}
                  onClick={() => void loadStatus(true)}
                  className="studio-action"
                >
                  <RefreshCw
                    strokeWidth={1.5}
                    className={`size-3 ${loadingStatus ? 'animate-spin' : ''}`}
                  />
                  <span>{t('settings.computer.actions.refresh')}</span>
                </button>

                <button
                  type="button"
                  disabled={!supported || !enabled || !status?.helperAvailable || toggling || testing}
                  onClick={() => void handleTestConnection()}
                  className="studio-action studio-action-accent"
                >
                  {testing ? (
                    <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                  ) : (
                    <Activity strokeWidth={1.5} className="size-3" />
                  )}
                  <span>
                    {testing
                      ? t('settings.computer.actions.testing')
                      : t('settings.computer.actions.test')}
                  </span>
                </button>
              </div>

              {testResult && (
                <div
                  className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-caption ${
                    testFullyReady
                      ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                      : testPartial
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                        : 'border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200'
                  }`}
                >
                  {testFullyReady ? (
                    <Check strokeWidth={1.75} className="mt-0.5 size-3.5 shrink-0" />
                  ) : (
                    <AlertCircle strokeWidth={1.6} className="mt-0.5 size-3.5 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-medium tabular-nums">
                      {testFullyReady
                        ? t('settings.computer.test.successSummary', {
                            latencyMs: Math.max(0, Math.round(testResult.latencyMs)),
                            appCount: testResult.appCount
                          })
                        : testPartial
                          ? t('settings.computer.test.partialTitle', {
                              latencyMs: Math.max(0, Math.round(testResult.latencyMs))
                            })
                          : t('settings.computer.test.failedTitle')}
                    </div>
                    {testPartial ? (
                      <div className="break-words text-micro opacity-90">
                        {t('settings.computer.test.partialPermissions', {
                          missing: missingTestPermissions.join(t('chat.listSeparator'))
                        })}
                      </div>
                    ) : null}
                    {testResult.ok && activeTestCapabilitiesList ? (
                      <div className="text-micro opacity-85">
                        {t('settings.computer.test.capabilitiesNote', {
                          list: activeTestCapabilitiesList
                        })}
                      </div>
                    ) : null}
                    {!testResult.ok ? (
                      <div className="break-words text-micro opacity-90">
                        {testResult.error || t('settings.computer.test.failedFallback')}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          </StudioGroupCard>
        </>
      )}

      {/* 3. Safety & Scope */}
      <StudioSectionHeader
        title={t('settings.computer.sectionSafety')}
        subtitle={t('settings.computer.sectionSafetySubtitle')}
      />
      <StudioGroupCard>
        {safetyItems.map((item) => {
          const Icon = item.icon
          return (
            <div key={item.id} className="flex items-start gap-3 px-4 py-3">
              <Icon
                strokeWidth={1.5}
                className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]"
              />
              <div className="min-w-0 flex-1">
                <div className="text-body-sm text-[var(--ink-primary)]">{item.title}</div>
                <div className="mt-0.5 text-caption text-[var(--ink-muted)]">{item.desc}</div>
              </div>
            </div>
          )
        })}
      </StudioGroupCard>
    </div>
  )
}
