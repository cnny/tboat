import {
  UpdateManifestSchema,
  evaluateUpdateAvailability,
  type UpdateAvailabilityResult,
  type UpdateManifest,
} from '@tboat/protocol';

export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 3_000;
export const DEFAULT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export type UpdateCheckStatus = 'disabled' | 'ok' | 'offline';

export interface UpdateCheckerOptions {
  enabled: boolean;
  manifestUrl: string;
  currentServerVersion: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface UpdateStatusQueryOptions {
  desktopVersion?: string | null;
  connectorVersion?: string | null;
  platformKey?: string;
  forceRefresh?: boolean;
}

export interface UpdateStatusResponse {
  enabled: boolean;
  status: UpdateCheckStatus;
  checkedAt: string | null;
  cached: boolean;
  manifestPublishedAt: string | null;
  server: UpdateAvailabilityResult | null;
  desktop: UpdateAvailabilityResult | null;
  connector: UpdateAvailabilityResult | null;
}

interface CachedManifestEntry {
  manifest: UpdateManifest;
  fetchedAtMs: number;
}

function isAllowedManifestUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export class UpdateChecker {
  private readonly enabled: boolean;
  private readonly manifestUrl: string;
  private readonly currentServerVersion: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private cache: CachedManifestEntry | null = null;
  private inFlight: Promise<CachedManifestEntry | null> | null = null;

  constructor(options: UpdateCheckerOptions) {
    this.enabled = options.enabled;
    this.manifestUrl = options.manifestUrl.trim();
    this.currentServerVersion = options.currentServerVersion;
    this.timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
    this.cacheTtlMs =
      options.cacheTtlMs !== undefined && options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : DEFAULT_UPDATE_CACHE_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  public clearCache(): void {
    this.cache = null;
  }

  public async getUpdateStatus(
    options: UpdateStatusQueryOptions = {},
  ): Promise<UpdateStatusResponse> {
    if (!this.enabled) {
      return {
        enabled: false,
        status: 'disabled',
        checkedAt: null,
        cached: false,
        manifestPublishedAt: null,
        server: null,
        desktop: null,
        connector: null,
      };
    }

    const nowMs = this.now();
    if (
      !options.forceRefresh &&
      this.cache &&
      nowMs - this.cache.fetchedAtMs < this.cacheTtlMs
    ) {
      return this.formatOkResponse(this.cache, true, options);
    }

    const fetched = await this.fetchAndCacheManifest();
    if (!fetched) {
      return {
        enabled: true,
        status: 'offline',
        checkedAt: new Date(this.now()).toISOString(),
        cached: false,
        manifestPublishedAt: null,
        server: null,
        desktop: null,
        connector: null,
      };
    }

    return this.formatOkResponse(fetched, false, options);
  }

  private formatOkResponse(
    entry: CachedManifestEntry,
    cached: boolean,
    options: UpdateStatusQueryOptions,
  ): UpdateStatusResponse {
    const desktopCurrent =
      options.desktopVersion?.trim() || this.currentServerVersion;
    const connectorCurrent =
      options.connectorVersion?.trim() || this.currentServerVersion;

    return {
      enabled: true,
      status: 'ok',
      checkedAt: new Date(entry.fetchedAtMs).toISOString(),
      cached,
      manifestPublishedAt: entry.manifest.publishedAt,
      server: evaluateUpdateAvailability(
        'server',
        this.currentServerVersion,
        entry.manifest,
      ),
      desktop: evaluateUpdateAvailability(
        'desktop',
        desktopCurrent,
        entry.manifest,
        options.platformKey ? { platformKey: options.platformKey } : undefined,
      ),
      connector: evaluateUpdateAvailability(
        'connector',
        connectorCurrent,
        entry.manifest,
      ),
    };
  }

  private async fetchAndCacheManifest(): Promise<CachedManifestEntry | null> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const work = this.executeStaticFetch().then((entry) => {
      if (entry) {
        this.cache = entry;
      }
      return entry;
    });

    this.inFlight = work;
    try {
      return await work;
    } finally {
      if (this.inFlight === work) {
        this.inFlight = null;
      }
    }
  }

  private async executeStaticFetch(): Promise<CachedManifestEntry | null> {
    if (!isAllowedManifestUrl(this.manifestUrl)) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      // Strictly static GET with ZERO user/team/company telemetry or custom tracking headers.
      const res = await this.fetchImpl(this.manifestUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        return null;
      }

      const raw = await res.json();
      const parsed = UpdateManifestSchema.safeParse(raw);
      if (!parsed.success) {
        return null;
      }

      return {
        manifest: parsed.data,
        fetchedAtMs: this.now(),
      };
    } catch {
      // Strictly fail-open: network errors, timeouts, and invalid JSON never throw or degrade server availability.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
