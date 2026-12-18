import {
  DEFAULT_UPDATE_MANIFEST_URL,
  UpdateManifestSchema,
  evaluateUpdateAvailability
} from '@tboat/protocol'
import type {
  AppSettings,
  TboatDesktopUpdateStatus,
  TboatUpdateSettings,
  UpdateAppSettingsPatch
} from '../shared/types.js'

const DEFAULT_TIMEOUT_MS = 3_000
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000

export interface DesktopUpdateSettingsProvider {
  getSync(): Pick<AppSettings, 'updateCheckEnabled' | 'updateManifestUrl'>
  update(patch: UpdateAppSettingsPatch): Promise<AppSettings>
}

export interface DesktopUpdateCheckerOptions {
  currentVersion: string
  settingsStore: DesktopUpdateSettingsProvider
  onStatusChange?: (status: TboatDesktopUpdateStatus) => void
  fetchImpl?: typeof fetch
  timeoutMs?: number
  cacheTtlMs?: number
  platformKey?: string
  envManifestUrl?: string
  isTestEnv?: boolean
}

function sanitizeHttpUrl(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {
    // Ignore invalid URL
  }
  return ''
}

function defaultPlatformKey(): string {
  return `${process.platform}-${process.arch}`
}

function isAutomatedTestEnv(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  )
}

/**
 * Privacy-preserving static update checker for TBoat Desktop.
 *
 * Security & Offline Guarantees:
 * - Pure static `GET` to a configurable manifest JSON URL with `Accept: application/json` ONLY.
 * - Zero PII, zero telemetry, zero user/team/machine identifiers or tracking headers.
 * - Strict 3-second timeout and fail-silent offline handling (never throws or blocks startup).
 * - Respects persisted `updateCheckEnabled` opt-out setting and skips automatic startup polling in test env.
 */
export class DesktopUpdateChecker {
  private readonly currentVersion: string
  private readonly settingsStore: DesktopUpdateSettingsProvider
  private readonly onStatusChange?: (status: TboatDesktopUpdateStatus) => void
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly platformKey: string
  private readonly envManifestUrl: string
  private readonly isTestEnv: boolean

  private lastStatus: TboatDesktopUpdateStatus | null = null
  private lastCheckedAtMs = 0
  private inFlight: Promise<TboatDesktopUpdateStatus> | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: DesktopUpdateCheckerOptions) {
    this.currentVersion = options.currentVersion.trim() || '0.1.0'
    this.settingsStore = options.settingsStore
    this.onStatusChange = options.onStatusChange
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS
    this.cacheTtlMs =
      typeof options.cacheTtlMs === 'number' && options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : DEFAULT_CACHE_TTL_MS
    this.platformKey = options.platformKey ?? defaultPlatformKey()
    this.envManifestUrl = sanitizeHttpUrl(
      options.envManifestUrl !== undefined
        ? options.envManifestUrl
        : process.env.TBOAT_UPDATE_MANIFEST_URL
    )
    this.isTestEnv = options.isTestEnv ?? isAutomatedTestEnv()
  }

  public getUpdateSettings(): TboatUpdateSettings {
    const s = this.settingsStore.getSync()
    return {
      updateCheckEnabled: s.updateCheckEnabled !== false,
      updateManifestUrl: sanitizeHttpUrl(s.updateManifestUrl)
    }
  }

  public resolveManifestUrl(): string {
    const { updateManifestUrl } = this.getUpdateSettings()
    return updateManifestUrl || this.envManifestUrl || DEFAULT_UPDATE_MANIFEST_URL
  }

  public getStatus(): TboatDesktopUpdateStatus {
    const { updateCheckEnabled } = this.getUpdateSettings()
    const manifestUrl = this.resolveManifestUrl()
    if (!updateCheckEnabled) {
      return this.buildDisabledStatus(manifestUrl)
    }
    if (this.lastStatus && this.lastStatus.manifestUrl === manifestUrl) {
      return { ...this.lastStatus }
    }
    return {
      status: 'offline',
      enabled: true,
      checkedAt: null,
      manifestUrl,
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      securityAdvisory: false,
      releaseNotesUrl: null,
      downloadUrl: null,
      minSupportedVersion: null
    }
  }

  public async setUpdateSettings(patch: Partial<TboatUpdateSettings>): Promise<TboatUpdateSettings> {
    const updatePatch: UpdateAppSettingsPatch = {}
    if (typeof patch.updateCheckEnabled === 'boolean') {
      updatePatch.updateCheckEnabled = patch.updateCheckEnabled
    }
    if (typeof patch.updateManifestUrl === 'string') {
      updatePatch.updateManifestUrl = sanitizeHttpUrl(patch.updateManifestUrl)
    }
    await this.settingsStore.update(updatePatch)
    const next = this.getUpdateSettings()
    // Reset cached status whenever toggle or manifest URL changes
    this.lastStatus = null
    this.lastCheckedAtMs = 0
    if (!next.updateCheckEnabled) {
      const disabled = this.buildDisabledStatus(this.resolveManifestUrl())
      this.lastStatus = disabled
      this.onStatusChange?.({ ...disabled })
    }
    return next
  }

  public scheduleBackgroundCheck(delayMs = 8_000): void {
    if (this.disposed || this.isTestEnv) return
    if (!this.getUpdateSettings().updateCheckEnabled) return
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      if (this.disposed || !this.getUpdateSettings().updateCheckEnabled) return
      void this.checkForUpdates({ force: false }).catch(() => undefined)
    }, Math.max(0, delayMs))
    this.startupTimer.unref?.()
  }

  public dispose(): void {
    this.disposed = true
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  public async checkForUpdates(options?: { force?: boolean }): Promise<TboatDesktopUpdateStatus> {
    const force = Boolean(options?.force)
    const { updateCheckEnabled } = this.getUpdateSettings()
    const manifestUrl = this.resolveManifestUrl()

    if (!updateCheckEnabled) {
      const disabled = this.buildDisabledStatus(manifestUrl)
      this.lastStatus = disabled
      return { ...disabled }
    }

    if (
      !force &&
      this.lastStatus &&
      this.lastStatus.status === 'ok' &&
      this.lastStatus.manifestUrl === manifestUrl &&
      Date.now() - this.lastCheckedAtMs < this.cacheTtlMs
    ) {
      return { ...this.lastStatus }
    }

    if (this.inFlight && !force) {
      return this.inFlight
    }

    const run = this.fetchAndEvaluate(manifestUrl).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null
      }
    })
    this.inFlight = run
    return run
  }

  private buildDisabledStatus(manifestUrl: string): TboatDesktopUpdateStatus {
    return {
      status: 'disabled',
      enabled: false,
      checkedAt: null,
      manifestUrl,
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      securityAdvisory: false,
      releaseNotesUrl: null,
      downloadUrl: null,
      minSupportedVersion: null
    }
  }

  private buildOfflineStatus(manifestUrl: string, checkedAt: string): TboatDesktopUpdateStatus {
    return {
      status: 'offline',
      enabled: true,
      checkedAt,
      manifestUrl,
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      securityAdvisory: false,
      releaseNotesUrl: null,
      downloadUrl: null,
      minSupportedVersion: null
    }
  }

  private async fetchAndEvaluate(manifestUrl: string): Promise<TboatDesktopUpdateStatus> {
    const checkedAt = new Date().toISOString()
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error('Update check timed out'))
    }, this.timeoutMs)
    timer.unref?.()

    try {
      // Strictly static GET with zero PII/telemetry/custom tracking headers.
      const res = await this.fetchImpl(manifestUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        },
        signal: controller.signal
      })
      if (!res.ok) {
        const offline = this.buildOfflineStatus(manifestUrl, checkedAt)
        this.commitStatus(offline)
        return offline
      }
      const json: unknown = await res.json().catch(() => null)
      const parsed = UpdateManifestSchema.safeParse(json)
      if (!parsed.success) {
        const offline = this.buildOfflineStatus(manifestUrl, checkedAt)
        this.commitStatus(offline)
        return offline
      }

      const evaluated = evaluateUpdateAvailability('desktop', this.currentVersion, parsed.data, {
        platformKey: this.platformKey
      })
      const okStatus: TboatDesktopUpdateStatus = {
        status: 'ok',
        enabled: true,
        checkedAt,
        manifestUrl,
        currentVersion: evaluated.currentVersion,
        latestVersion: evaluated.latestVersion,
        updateAvailable: evaluated.updateAvailable,
        securityAdvisory: evaluated.securityAdvisory,
        releaseNotesUrl: evaluated.releaseNotesUrl,
        downloadUrl: evaluated.downloadUrl,
        minSupportedVersion: parsed.data.desktop.minSupportedVersion ?? null
      }
      this.commitStatus(okStatus)
      return okStatus
    } catch {
      // Fail-silent offline: never throw, never block startup, never trigger error popups.
      const offline = this.buildOfflineStatus(manifestUrl, checkedAt)
      this.commitStatus(offline)
      return offline
    } finally {
      clearTimeout(timer)
    }
  }

  private commitStatus(next: TboatDesktopUpdateStatus): void {
    if (this.disposed) return
    this.lastStatus = next
    this.lastCheckedAtMs = Date.now()
    this.onStatusChange?.({ ...next })
  }
}
