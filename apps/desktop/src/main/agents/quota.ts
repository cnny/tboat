import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { agentEnabled, configuredAgents, isDedicatedProvider, type ExternalAgent } from '../../shared/agents.js'
import type {
  AgentKind,
  AgentProvider,
  AppSettings,
  ProviderQuotaSnapshot,
  QuotaBucket,
  QuotaExtraUsage,
  QuotaFailureKind,
  QuotaSummaryState,
  QuotaWindow,
  RefreshQuotaOptions
} from '../../shared/types.js'
import type { AgyUsageProbeOptions, AgyUsageProbeResult } from './providers.js'
import type { AgentRuntimeIsolation, CodexRateLimitsRpcResult } from './types.js'

export const QUOTA_POLL_INTERVAL_MS = 900_000 // 15 min
export const QUOTA_INITIAL_DELAY_MS = 1_500 // 1.5s deferred startup refresh
export const QUOTA_FOCUS_THROTTLE_MS = 300_000 // 5 min window-focus refresh throttle
export const QUOTA_STALE_TRANSIENT_TTL_MS = 1_800_000 // 30 min stale-while-error retention
export const QUOTA_STALE_RATE_LIMIT_TTL_MS = 86_400_000 // 24h stale retention on rate-limit
export const QUOTA_BACKOFF_BASE_MS = 30_000 // 30s initial exponential backoff
export const QUOTA_BACKOFF_MAX_MS = 900_000 // 15 min cap
export const QUOTA_BACKOFF_MAX_STREAK = 8
export const CODEX_WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const CODEX_HTTP_TIMEOUT_MS = 10_000

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(Math.min(100, Math.max(0, value)))
}

/**
 * Normalizes epoch seconds, epoch milliseconds, or ISO-8601 date strings to epoch ms.
 * Epoch 0 (`0` or `"1970-01-01T00:00:00Z"`) returns `null` (unused/no active reset).
 */
export function normalizeEpochMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeEpochMs(Number(trimmed))
    }
    const parsed = Date.parse(trimmed)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return Math.round(parsed)
  }
  return null
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.trim().split('.')
  if (parts.length < 2 || !parts[1]) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const decoded = Buffer.from(padded, 'base64').toString('utf8')
    const parsed = JSON.parse(decoded) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function isJwtExpired(
  token: string,
  nowMs: number = Date.now(),
  skewMs = 30_000
): boolean {
  const payload = decodeJwtPayload(token)
  if (!payload) return false
  const expMs = normalizeEpochMs(payload.exp)
  if (expMs === null) return false
  return expMs <= nowMs + skewMs
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(nowMs + seconds * 1000)
    }
    return null
  }
  const parsedDate = Date.parse(trimmed)
  if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
    return Math.round(parsedDate)
  }
  return null
}

export function computeFailureBackoffMs(streak: number): number {
  if (!Number.isFinite(streak) || streak <= 0) return 0
  const clamped = Math.min(Math.max(1, Math.floor(streak)), QUOTA_BACKOFF_MAX_STREAK)
  return Math.min(QUOTA_BACKOFF_BASE_MS * Math.pow(2, clamped - 1), QUOTA_BACKOFF_MAX_MS)
}

export function createIdleQuotaSnapshot(provider: AgentKind): ProviderQuotaSnapshot {
  return {
    provider,
    status: 'idle',
    planType: null,
    accountLabel: null,
    session: null,
    weekly: null,
    buckets: undefined,
    extraUsage: null,
    updatedAt: null,
    lastCheckedAt: null,
    error: null,
    stale: false,
    source: null,
    failureKind: null,
    retryAtMs: null
  }
}

// ─── Codex Parsing & Auth Helpers ──────────────────────────────────────────

export interface CodexAuthCredentials {
  accessToken: string | null
  accountId: string | null
  accountLabel: string | null
  authType: 'chatgpt' | 'apiKey' | 'unknown'
  authFilePath: string | null
  missing: boolean
}

function extractEmailFromJwt(token: string | null): string | null {
  if (!token) return null
  const payload = decodeJwtPayload(token)
  if (!payload) return null
  const direct = asString(payload.email)
  if (direct) return direct
  const profile = payload['https://api.openai.com/profile']
  if (isRecord(profile)) {
    const profileEmail = asString(profile.email)
    if (profileEmail) return profileEmail
  }
  return null
}

export function parseCodexAuthJson(raw: unknown): Omit<CodexAuthCredentials, 'authFilePath' | 'missing'> {
  if (!isRecord(raw)) {
    return {
      accessToken: null,
      accountId: null,
      accountLabel: null,
      authType: 'unknown'
    }
  }
  const tokens = isRecord(raw.tokens) ? raw.tokens : null
  const accessToken =
    asString(tokens?.access_token) ??
    asString(tokens?.accessToken) ??
    asString(raw.access_token) ??
    asString(raw.accessToken)
  const accountId =
    asString(tokens?.account_id) ??
    asString(tokens?.accountId) ??
    asString(raw.account_id) ??
    asString(raw.accountId)
  const idToken = asString(tokens?.id_token) ?? asString(tokens?.idToken) ?? asString(raw.id_token)
  const accountLabel =
    asString(raw.email) ??
    extractEmailFromJwt(idToken) ??
    extractEmailFromJwt(accessToken)
  const apiKey = asString(raw.OPENAI_API_KEY) ?? asString(raw.openai_api_key) ?? asString(raw.apiKey)
  const authMode = asString(raw.auth_mode)?.toLowerCase() ?? asString(raw.authMode)?.toLowerCase()

  if (accessToken) {
    return {
      accessToken,
      accountId,
      accountLabel,
      authType: 'chatgpt'
    }
  }
  if (apiKey || authMode === 'apikey' || authMode === 'api_key') {
    return {
      accessToken: null,
      accountId: null,
      accountLabel: 'API Key',
      authType: 'apiKey'
    }
  }
  return {
    accessToken: null,
    accountId,
    accountLabel,
    authType: 'unknown'
  }
}

export async function readCodexAuthCredentials(options: {
  codexHomeDir: string | null
}): Promise<CodexAuthCredentials> {
  const home = options.codexHomeDir?.trim()
  if (home) {
    const filePath = path.join(home, 'auth.json')
    try {
      const content = await readFile(filePath, 'utf8')
      return {
        ...parseCodexAuthJson(JSON.parse(content)),
        authFilePath: filePath,
        missing: false
      }
    } catch {
      // Missing or unreadable credentials mean this TBoat account is signed out.
    }
  }

  return {
    accessToken: null,
    accountId: null,
    accountLabel: null,
    authType: 'unknown',
    authFilePath: null,
    missing: true
  }
}

function parseCodexWindow(
  raw: unknown,
  defaultWindowMinutes: number,
  nowMs: number
): QuotaWindow | null {
  if (!isRecord(raw)) return null

  let usedPercent: number | null = null
  const rawUsed =
    asFiniteNumber(raw.usedPercent) ??
    asFiniteNumber(raw.used_percent) ??
    asFiniteNumber(raw.utilization_percent) ??
    asFiniteNumber(raw.utilizationPercent)
  if (rawUsed !== null) {
    usedPercent = clampPercent(rawUsed)
  } else {
    const rawRemainingPct =
      asFiniteNumber(raw.remainingPercent) ?? asFiniteNumber(raw.remaining_percent)
    if (rawRemainingPct !== null) {
      usedPercent = clampPercent(100 - rawRemainingPct)
    } else {
      const rawRemainingFrac =
        asFiniteNumber(raw.remainingFraction) ?? asFiniteNumber(raw.remaining_fraction)
      if (rawRemainingFrac !== null) {
        usedPercent = clampPercent((1 - rawRemainingFrac) * 100)
      } else {
        const rawUtil = asFiniteNumber(raw.utilization)
        if (rawUtil !== null) {
          usedPercent = clampPercent(rawUtil <= 1 ? rawUtil * 100 : rawUtil)
        }
      }
    }
  }

  if (usedPercent === null) return null

  const explicitMinutes =
    asFiniteNumber(raw.windowMinutes) ??
    asFiniteNumber(raw.window_minutes) ??
    asFiniteNumber(raw.windowDurationMins) ??
    asFiniteNumber(raw.window_duration_mins)
  const explicitSeconds =
    asFiniteNumber(raw.limit_window_seconds) ??
    asFiniteNumber(raw.limitWindowSeconds) ??
    asFiniteNumber(raw.window_seconds) ??
    asFiniteNumber(raw.windowSeconds)
  const windowMinutes =
    explicitMinutes !== null && explicitMinutes > 0
      ? Math.round(explicitMinutes)
      : explicitSeconds !== null && explicitSeconds > 0
        ? Math.max(1, Math.round(explicitSeconds / 60))
        : defaultWindowMinutes

  let resetsAt =
    normalizeEpochMs(raw.resetsAt) ??
    normalizeEpochMs(raw.resets_at) ??
    normalizeEpochMs(raw.resetAt) ??
    normalizeEpochMs(raw.reset_at) ??
    normalizeEpochMs(raw.resetTime) ??
    normalizeEpochMs(raw.reset_time)

  if (resetsAt === null) {
    const resetAfterSec =
      asFiniteNumber(raw.reset_after_seconds) ?? asFiniteNumber(raw.resetAfterSeconds)
    if (resetAfterSec !== null && resetAfterSec > 0) {
      resetsAt = Math.round(nowMs + resetAfterSec * 1000)
    }
  }

  return {
    usedPercent,
    windowMinutes,
    resetsAt,
    resetDescription:
      asString(raw.resetDescription) ?? asString(raw.reset_description) ?? null,
    label: asString(raw.label) ?? asString(raw.name) ?? null
  }
}

function parseCodexExtraUsage(
  root: Record<string, unknown>,
  rateLimitsObj: Record<string, unknown>
): QuotaExtraUsage | null {
  const direct = isRecord(root.extraUsage)
    ? root.extraUsage
    : isRecord(root.extra_usage)
      ? root.extra_usage
      : isRecord(rateLimitsObj.extraUsage)
        ? rateLimitsObj.extraUsage
        : isRecord(rateLimitsObj.extra_usage)
          ? rateLimitsObj.extra_usage
          : null

  if (direct) {
    const spent =
      asFiniteNumber(direct.spent) ??
      asFiniteNumber(direct.used) ??
      asFiniteNumber(direct.used_credits)
    const spendLimit =
      asFiniteNumber(direct.spendLimit) ??
      asFiniteNumber(direct.spend_limit) ??
      asFiniteNumber(direct.limit) ??
      asFiniteNumber(direct.monthly_limit)
    const balance = asFiniteNumber(direct.balance)
    const spentPercent =
      asFiniteNumber(direct.spentPercent) ??
      asFiniteNumber(direct.spent_percent) ??
      (spent !== null && spendLimit !== null && spendLimit > 0
        ? clampPercent((spent / spendLimit) * 100)
        : null)
    const currencyCode =
      asString(direct.currencyCode) ?? asString(direct.currency_code) ?? asString(direct.currency)
    const unitRaw = asString(direct.unit)?.toLowerCase()
    const unit: 'currency' | 'credits' | null =
      unitRaw === 'currency' || unitRaw === 'credits'
        ? unitRaw
        : currencyCode
          ? 'currency'
          : balance !== null
            ? 'credits'
            : null
    return {
      enabled: Boolean(direct.enabled ?? direct.is_enabled ?? direct.isEnabled ?? true),
      balance,
      spent,
      spendLimit,
      spentPercent,
      unit,
      currencyCode,
      resetsAt:
        normalizeEpochMs(direct.resetsAt) ??
        normalizeEpochMs(direct.resets_at) ??
        normalizeEpochMs(direct.reset_at),
      disabledReason:
        asString(direct.disabledReason) ?? asString(direct.disabled_reason) ?? null
    }
  }

  const spendControl = isRecord(root.spend_control)
    ? root.spend_control
    : isRecord(root.spendControl)
      ? root.spendControl
      : isRecord(rateLimitsObj.spend_control)
        ? rateLimitsObj.spend_control
        : isRecord(rateLimitsObj.spendControl)
          ? rateLimitsObj.spendControl
          : null
  const individualLimit = isRecord(spendControl?.individual_limit)
    ? spendControl.individual_limit
    : isRecord(spendControl?.individualLimit)
      ? spendControl.individualLimit
      : isRecord(rateLimitsObj.individualLimit)
        ? rateLimitsObj.individualLimit
        : isRecord(rateLimitsObj.individual_limit)
          ? rateLimitsObj.individual_limit
          : null

  if (individualLimit) {
    const spent =
      asFiniteNumber(individualLimit.spent) ??
      asFiniteNumber(individualLimit.used) ??
      asFiniteNumber(individualLimit.current_spend) ??
      asFiniteNumber(individualLimit.currentSpend)
    const spendLimit =
      asFiniteNumber(individualLimit.limit) ??
      asFiniteNumber(individualLimit.spend_limit) ??
      asFiniteNumber(individualLimit.spendLimit) ??
      asFiniteNumber(individualLimit.max_spend)
    const currencyCode =
      asString(individualLimit.currency) ??
      asString(individualLimit.currency_code) ??
      asString(individualLimit.currencyCode) ??
      'USD'
    const spentPercent =
      spent !== null && spendLimit !== null && spendLimit > 0
        ? clampPercent((spent / spendLimit) * 100)
        : asFiniteNumber(individualLimit.used_percent) ??
          asFiniteNumber(individualLimit.usedPercent)
    if (spent !== null || spendLimit !== null) {
      return {
        enabled: Boolean(individualLimit.enabled ?? individualLimit.is_enabled ?? true),
        balance:
          spent !== null && spendLimit !== null ? Math.max(0, spendLimit - spent) : null,
        spent,
        spendLimit,
        spentPercent,
        unit: 'currency',
        currencyCode,
        resetsAt:
          normalizeEpochMs(individualLimit.resets_at) ??
          normalizeEpochMs(individualLimit.resetsAt) ??
          normalizeEpochMs(individualLimit.reset_at),
        disabledReason:
          asString(individualLimit.disabled_reason) ??
          asString(individualLimit.disabledReason) ??
          null
      }
    }
  }

  const credits = isRecord(rateLimitsObj.credits)
    ? rateLimitsObj.credits
    : isRecord(root.credits)
      ? root.credits
      : null
  if (credits) {
    const hasCredits = Boolean(credits.hasCredits ?? credits.has_credits ?? credits.enabled)
    const unlimited = Boolean(credits.unlimited)
    const balance = asFiniteNumber(credits.balance)
    if (hasCredits || unlimited || balance !== null) {
      return {
        enabled: hasCredits || unlimited,
        balance,
        spent: null,
        spendLimit: null,
        spentPercent: null,
        unit: 'credits',
        currencyCode: null,
        resetsAt: null,
        disabledReason: null
      }
    }
  }

  return null
}

function assignCodexSessionAndWeekly(
  primary: QuotaWindow | null,
  secondary: QuotaWindow | null
): { session: QuotaWindow | null; weekly: QuotaWindow | null } {
  if (primary && secondary) {
    if (primary.windowMinutes > secondary.windowMinutes) {
      return { session: secondary, weekly: primary }
    }
    return { session: primary, weekly: secondary }
  }
  if (primary) {
    // Weekly-only tiers (e.g. prolite with single 10080m / 7d primary window)
    if (primary.windowMinutes >= 24 * 60) {
      return { session: null, weekly: primary }
    }
    return { session: primary, weekly: null }
  }
  if (secondary) {
    return { session: null, weekly: secondary }
  }
  return { session: null, weekly: null }
}

function extractExtraCodexBuckets(
  root: Record<string, unknown>,
  nowMs: number
): QuotaBucket[] | undefined {
  const byLimitId = isRecord(root.rateLimitsByLimitId)
    ? root.rateLimitsByLimitId
    : isRecord(root.rate_limits_by_limit_id)
      ? root.rate_limits_by_limit_id
      : null
  if (!byLimitId) return undefined

  const entries = Object.entries(byLimitId)
  if (entries.length <= 1) return undefined

  const buckets: QuotaBucket[] = []
  for (const [limitId, rawLimit] of entries) {
    if (!isRecord(rawLimit)) continue
    const label = asString(rawLimit.limitName) ?? asString(rawLimit.limit_name) ?? limitId
    const primary = parseCodexWindow(
      rawLimit.primary ?? rawLimit.primary_window ?? rawLimit.primaryWindow,
      300,
      nowMs
    )
    const secondary = parseCodexWindow(
      rawLimit.secondary ?? rawLimit.secondary_window ?? rawLimit.secondaryWindow,
      10080,
      nowMs
    )
    if (primary) {
      buckets.push({
        id: `${limitId}-primary`,
        name: label,
        group: limitId,
        windowName: primary.windowMinutes >= 24 * 60 ? 'weekly' : '5h',
        usedPercent: primary.usedPercent,
        windowMinutes: primary.windowMinutes,
        resetsAt: primary.resetsAt
      })
    }
    if (secondary) {
      buckets.push({
        id: `${limitId}-secondary`,
        name: label,
        group: limitId,
        windowName: secondary.windowMinutes >= 24 * 60 ? 'weekly' : '5h',
        usedPercent: secondary.usedPercent,
        windowMinutes: secondary.windowMinutes,
        resetsAt: secondary.resetsAt
      })
    }
  }
  return buckets.length > 0 ? buckets : undefined
}

export function parseCodexRpcQuota(
  result: CodexRateLimitsRpcResult,
  options?: { now?: number; source?: 'rpc' | 'live-session' }
): ProviderQuotaSnapshot {
  const now = options?.now ?? Date.now()
  const source = options?.source ?? 'rpc'

  const rawAccountRoot = isRecord(result.account) ? result.account : null
  const accountObj = isRecord(rawAccountRoot?.account)
    ? rawAccountRoot.account
    : rawAccountRoot
  const accountType = asString(accountObj?.type)?.toLowerCase() ?? ''

  if (accountType === 'apikey' || accountType === 'api_key') {
    return {
      provider: 'codex',
      status: 'unavailable',
      planType: null,
      accountLabel: 'API Key',
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'Quota tracking is unavailable when authenticated with an OpenAI API key',
      stale: false,
      source,
      failureKind: 'usage-unavailable',
      retryAtMs: null
    }
  }

  const root = isRecord(result.rateLimits) ? result.rateLimits : {}
  const byLimitId = isRecord(root.rateLimitsByLimitId)
    ? root.rateLimitsByLimitId
    : isRecord(root.rate_limits_by_limit_id)
      ? root.rate_limits_by_limit_id
      : null
  const fallbackById = byLimitId
    ? isRecord(byLimitId.codex)
      ? byLimitId.codex
      : Object.values(byLimitId).find(isRecord) ?? null
    : null

  const rateLimitsObj: Record<string, unknown> = isRecord(root.rateLimits)
    ? root.rateLimits
    : isRecord(root.rate_limits)
      ? root.rate_limits
      : isRecord(root.rate_limit)
        ? root.rate_limit
        : isRecord(root.rateLimit)
          ? root.rateLimit
          : fallbackById ?? root

  const primary = parseCodexWindow(
    rateLimitsObj.primary ?? rateLimitsObj.primary_window ?? rateLimitsObj.primaryWindow,
    300,
    now
  )
  const secondary = parseCodexWindow(
    rateLimitsObj.secondary ?? rateLimitsObj.secondary_window ?? rateLimitsObj.secondaryWindow,
    10080,
    now
  )
  const { session, weekly } = assignCodexSessionAndWeekly(primary, secondary)
  const extraUsage = parseCodexExtraUsage(root, rateLimitsObj)
  const buckets = extractExtraCodexBuckets(root, now)

  const planType =
    asString(rateLimitsObj.planType) ??
    asString(rateLimitsObj.plan_type) ??
    asString(root.planType) ??
    asString(root.plan_type) ??
    asString(accountObj?.planType) ??
    asString(accountObj?.plan_type) ??
    null
  const accountLabel =
    asString(accountObj?.email) ??
    asString(accountObj?.workspaceName) ??
    asString(accountObj?.workspace_name) ??
    asString(accountObj?.name) ??
    asString(root.email) ??
    null

  if (!session && !weekly && !extraUsage) {
    return {
      provider: 'codex',
      status: 'error',
      planType,
      accountLabel,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'Codex RPC response contained no rate limit windows',
      stale: false,
      source,
      failureKind: 'parse',
      retryAtMs: null
    }
  }

  return {
    provider: 'codex',
    status: 'ok',
    planType,
    accountLabel,
    session,
    weekly,
    buckets,
    extraUsage,
    updatedAt: now,
    lastCheckedAt: now,
    error: null,
    stale: false,
    source,
    failureKind: null,
    retryAtMs: null
  }
}

export function parseCodexWhamUsagePayload(
  payload: unknown,
  options?: { now?: number; accountLabel?: string | null }
): ProviderQuotaSnapshot {
  const now = options?.now ?? Date.now()
  if (!isRecord(payload)) {
    return {
      provider: 'codex',
      status: 'error',
      planType: null,
      accountLabel: options?.accountLabel ?? null,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'Invalid ChatGPT usage JSON payload',
      stale: false,
      source: 'oauth',
      failureKind: 'parse',
      retryAtMs: null
    }
  }

  const rateLimitObj: Record<string, unknown> = isRecord(payload.rate_limit)
    ? payload.rate_limit
    : isRecord(payload.rateLimit)
      ? payload.rateLimit
      : isRecord(payload.rateLimits)
        ? payload.rateLimits
        : payload

  const primary = parseCodexWindow(
    rateLimitObj.primary_window ?? rateLimitObj.primaryWindow ?? rateLimitObj.primary,
    300,
    now
  )
  const secondary = parseCodexWindow(
    rateLimitObj.secondary_window ?? rateLimitObj.secondaryWindow ?? rateLimitObj.secondary,
    10080,
    now
  )
  const { session, weekly } = assignCodexSessionAndWeekly(primary, secondary)
  const extraUsage = parseCodexExtraUsage(payload, rateLimitObj)

  const userObj = isRecord(payload.user) ? payload.user : null
  const planType =
    asString(payload.plan_type) ??
    asString(payload.planType) ??
    asString(rateLimitObj.plan_type) ??
    asString(rateLimitObj.planType) ??
    null
  const accountLabel =
    asString(payload.email) ??
    asString(payload.account_email) ??
    asString(userObj?.email) ??
    options?.accountLabel ??
    null

  if (!session && !weekly && !extraUsage) {
    return {
      provider: 'codex',
      status: 'error',
      planType,
      accountLabel,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'ChatGPT usage payload contained no rate limit windows',
      stale: false,
      source: 'oauth',
      failureKind: 'parse',
      retryAtMs: null
    }
  }

  return {
    provider: 'codex',
    status: 'ok',
    planType,
    accountLabel,
    session,
    weekly,
    buckets: undefined,
    extraUsage,
    updatedAt: now,
    lastCheckedAt: now,
    error: null,
    stale: false,
    source: 'oauth',
    failureKind: null,
    retryAtMs: null
  }
}

// ─── Antigravity Quota Parser ──────────────────────────────────────────────

function normalizeAgyWindowName(
  rawWindow: unknown,
  rawName: string,
  rawId: string,
  explicitMinutes: number | null
): '5h' | 'weekly' | string | null {
  const s = asString(rawWindow)?.toLowerCase()
  if (s) {
    if (s === '5h' || s === '5-hour' || s === 'five_hour' || s === 'five-hour' || s === 'session') {
      return '5h'
    }
    if (s === 'weekly' || s === '7d' || s === 'week' || s === '1w' || s === 'seven_day') {
      return 'weekly'
    }
    return s
  }
  const combined = `${rawId} ${rawName}`.toLowerCase()
  if (/\b(?:weekly|7d|7-day|week)\b/.test(combined)) return 'weekly'
  if (/\b(?:5h|5-hour|five[\s-]?hour|session)\b/.test(combined)) return '5h'
  if (explicitMinutes !== null) {
    if (explicitMinutes >= 24 * 60) return 'weekly'
    if (explicitMinutes === 300) return '5h'
  }
  return null
}

function isGenericAgyBucketName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return (
    !lower ||
    lower === '5h' ||
    lower === 'weekly' ||
    lower === '7d' ||
    lower.includes('limit remaining') ||
    lower === 'five hour limit' ||
    lower === 'weekly limit'
  )
}

interface ParsedAgyBucketEntry {
  bucket: QuotaBucket
  description: string | null
}

function parseSingleAgyBucket(
  raw: unknown,
  groupName: string | null,
  idx: number
): ParsedAgyBucketEntry | null {
  if (!isRecord(raw)) return null

  let usedPercent: number | null = null
  const rawUsedPct = asFiniteNumber(raw.used_percent) ?? asFiniteNumber(raw.usedPercent)
  if (rawUsedPct !== null) {
    usedPercent = clampPercent(rawUsedPct)
  } else {
    const rawUsedFrac = asFiniteNumber(raw.used_fraction) ?? asFiniteNumber(raw.usedFraction)
    if (rawUsedFrac !== null) {
      usedPercent = clampPercent(rawUsedFrac * 100)
    } else {
      const rawRemFrac =
        asFiniteNumber(raw.remaining_fraction) ?? asFiniteNumber(raw.remainingFraction)
      if (rawRemFrac !== null) {
        usedPercent = clampPercent((1 - rawRemFrac) * 100)
      } else {
        const rawRemPct =
          asFiniteNumber(raw.remaining_percent) ?? asFiniteNumber(raw.remainingPercent)
        if (rawRemPct !== null) {
          usedPercent = clampPercent(100 - rawRemPct)
        }
      }
    }
  }

  if (usedPercent === null) return null

  const explicitMinutes =
    asFiniteNumber(raw.windowMinutes) ??
    asFiniteNumber(raw.window_minutes) ??
    asFiniteNumber(raw.windowDurationMins) ??
    (() => {
      const sec = asFiniteNumber(raw.limit_window_seconds) ?? asFiniteNumber(raw.window_seconds)
      return sec !== null && sec > 0 ? Math.round(sec / 60) : null
    })()

  const resolvedGroup =
    groupName ??
    asString(raw.group) ??
    asString(raw.groupName) ??
    asString(raw.group_name) ??
    null
  const rawName =
    asString(raw.name) ??
    asString(raw.modelName) ??
    asString(raw.model_name) ??
    asString(raw.modelId) ??
    asString(raw.model_id) ??
    asString(raw.id) ??
    `Pool ${idx + 1}`
  const rawId =
    asString(raw.id) ??
    asString(raw.modelId) ??
    asString(raw.model_id) ??
    `${resolvedGroup ? `${resolvedGroup}-` : ''}${rawName}-${idx}`

  const windowName = normalizeAgyWindowName(
    raw.window ?? raw.windowName ?? raw.window_name ?? raw.period,
    rawName,
    rawId,
    explicitMinutes
  )
  const windowMinutes =
    explicitMinutes !== null && explicitMinutes > 0
      ? Math.round(explicitMinutes)
      : windowName === 'weekly'
        ? 10080
        : windowName === '5h'
          ? 300
          : null

  const resetsAt =
    normalizeEpochMs(raw.reset_time) ??
    normalizeEpochMs(raw.resetTime) ??
    normalizeEpochMs(raw.resetsAt) ??
    normalizeEpochMs(raw.resets_at) ??
    normalizeEpochMs(raw.reset_at) ??
    normalizeEpochMs(raw.resetAt)

  const displayName =
    resolvedGroup && isGenericAgyBucketName(rawName)
      ? `${resolvedGroup}${windowName === 'weekly' ? ' · 7d' : windowName === '5h' ? ' · 5h' : ''}`
      : rawName

  const disabled = Boolean(raw.disabled)
  const bucket: QuotaBucket = {
    id: rawId,
    name: displayName,
    group: resolvedGroup,
    windowName,
    usedPercent,
    windowMinutes,
    resetsAt,
    ...(disabled ? { disabled: true } : {})
  }

  return {
    bucket,
    description: asString(raw.description) ?? asString(raw.resetDescription) ?? null
  }
}

function parseAgyExtraUsage(roots: Array<Record<string, unknown>>): QuotaExtraUsage | null {
  for (const obj of roots) {
    const rawCredits =
      obj.ai_credits ?? obj.aiCredits ?? obj.credits ?? obj.extra_usage ?? obj.extraUsage
    if (typeof rawCredits === 'number' && Number.isFinite(rawCredits)) {
      return {
        enabled: true,
        balance: rawCredits,
        unit: 'credits',
        currencyCode: null
      }
    }
    if (isRecord(rawCredits)) {
      const balance =
        asFiniteNumber(rawCredits.balance) ??
        asFiniteNumber(rawCredits.remaining) ??
        asFiniteNumber(rawCredits.available)
      const spent = asFiniteNumber(rawCredits.spent) ?? asFiniteNumber(rawCredits.used)
      const spendLimit =
        asFiniteNumber(rawCredits.limit) ??
        asFiniteNumber(rawCredits.spendLimit) ??
        asFiniteNumber(rawCredits.spend_limit) ??
        asFiniteNumber(rawCredits.total)
      if (balance !== null || spent !== null || spendLimit !== null) {
        const currencyCode =
          asString(rawCredits.currencyCode) ?? asString(rawCredits.currency)
        return {
          enabled: Boolean(rawCredits.enabled ?? rawCredits.is_enabled ?? true),
          balance,
          spent,
          spendLimit,
          spentPercent:
            spent !== null && spendLimit !== null && spendLimit > 0
              ? clampPercent((spent / spendLimit) * 100)
              : null,
          unit: currencyCode ? 'currency' : 'credits',
          currencyCode,
          resetsAt:
            normalizeEpochMs(rawCredits.resetsAt) ??
            normalizeEpochMs(rawCredits.reset_time) ??
            normalizeEpochMs(rawCredits.resets_at),
          disabledReason:
            asString(rawCredits.disabledReason) ?? asString(rawCredits.disabled_reason) ?? null
        }
      }
    }
  }
  return null
}

function pickWorstBucket(entries: ParsedAgyBucketEntry[]): ParsedAgyBucketEntry | null {
  if (entries.length === 0) return null
  const geminiPreferred = entries.filter((entry) =>
    /gemini/i.test(`${entry.bucket.group ?? ''} ${entry.bucket.id} ${entry.bucket.name}`)
  )
  const pool = geminiPreferred.length > 0 ? geminiPreferred : entries
  return pool.reduce((worst, cur) => {
    if (cur.bucket.usedPercent > worst.bucket.usedPercent) return cur
    if (cur.bucket.usedPercent < worst.bucket.usedPercent) return worst
    if (
      cur.bucket.resetsAt !== null &&
      (worst.bucket.resetsAt === null || cur.bucket.resetsAt < worst.bucket.resetsAt)
    ) {
      return cur
    }
    return worst
  })
}

function parseAgyResponseTsvFallback(responseText: string): ParsedAgyBucketEntry[] {
  const entries: ParsedAgyBucketEntry[] = []
  const lines = responseText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i]!.split('\t').map((c) => c.trim())
    if (cols.length < 3) continue
    const groupName = cols[0]!
    const label = cols[1]!
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(cols[2]!)
    if (!pctMatch) continue
    const rawPct = Number(pctMatch[1])
    if (!Number.isFinite(rawPct)) continue
    const isRemaining = /remaining/i.test(label)
    const usedPercent = clampPercent(isRemaining ? 100 - rawPct : rawPct)
    const windowName = normalizeAgyWindowName(null, label, groupName, null)
    const windowMinutes = windowName === 'weekly' ? 10080 : windowName === '5h' ? 300 : null
    const resetsAt = cols[3] ? normalizeEpochMs(cols[3]) : null
    entries.push({
      bucket: {
        id: `tsv-${i}-${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        name: `${groupName}${windowName === 'weekly' ? ' · 7d' : windowName === '5h' ? ' · 5h' : ''}`,
        group: groupName,
        windowName,
        usedPercent,
        windowMinutes,
        resetsAt
      },
      description: null
    })
  }
  return entries
}

export function parseAntigravityQuotaPayload(
  payload: unknown,
  options?: { now?: number }
): ProviderQuotaSnapshot {
  const now = options?.now ?? Date.now()
  let parsed: unknown = payload
  if (typeof payload === 'string') {
    const trimmed = payload.trim()
    if (!trimmed) {
      return {
        provider: 'antigravity',
        status: 'error',
        planType: null,
        accountLabel: null,
        session: null,
        weekly: null,
        buckets: undefined,
        extraUsage: null,
        updatedAt: null,
        lastCheckedAt: now,
        error: 'Empty Antigravity usage output',
        stale: false,
        source: 'cli',
        failureKind: 'parse',
        retryAtMs: null
      }
    }
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return {
        provider: 'antigravity',
        status: 'error',
        planType: null,
        accountLabel: null,
        session: null,
        weekly: null,
        buckets: undefined,
        extraUsage: null,
        updatedAt: null,
        lastCheckedAt: now,
        error: 'Failed to parse Antigravity usage JSON',
        stale: false,
        source: 'cli',
        failureKind: 'parse',
        retryAtMs: null
      }
    }
  }

  if (!isRecord(parsed)) {
    return {
      provider: 'antigravity',
      status: 'error',
      planType: null,
      accountLabel: null,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'Invalid Antigravity usage payload',
      stale: false,
      source: 'cli',
      failureKind: 'parse',
      retryAtMs: null
    }
  }

  const rawStatus = asString(parsed.status)?.toUpperCase()
  if (rawStatus && rawStatus !== 'SUCCESS' && rawStatus !== 'OK') {
    const errText =
      asString(parsed.error) ??
      asString(parsed.message) ??
      asString(parsed.response) ??
      `Antigravity usage returned status ${rawStatus}`
    const lowerErr = errText.toLowerCase()
    const authErr =
      lowerErr.includes('sign in') ||
      lowerErr.includes('unauthenticated') ||
      lowerErr.includes('not logged in') ||
      lowerErr.includes('credentials')
    return {
      provider: 'antigravity',
      status: authErr ? 'unavailable' : 'error',
      planType: null,
      accountLabel: null,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: errText,
      stale: false,
      source: 'cli',
      failureKind: authErr ? 'missing-credentials' : 'unknown',
      retryAtMs: null
    }
  }

  const commandObj = isRecord(parsed.command) ? parsed.command : null
  const commandDataObj = isRecord(commandObj?.data) ? commandObj.data : null
  const topDataObj = isRecord(parsed.data) ? parsed.data : null
  const roots: Array<Record<string, unknown>> = [parsed, commandObj, commandDataObj, topDataObj].filter(
    (r): r is Record<string, unknown> => Boolean(r)
  )

  const planType =
    roots
      .map(
        (r) =>
          asString(r.plan) ??
          asString(r.planType) ??
          asString(r.plan_type) ??
          asString(r.tier) ??
          asString(r.subscription_tier) ??
          (isRecord(r.account) ? asString(r.account.tier) ?? asString(r.account.plan) : null)
      )
      .find(Boolean) ?? null

  const accountLabel =
    roots
      .map(
        (r) =>
          asString(r.email) ??
          asString(r.account) ??
          (isRecord(r.account) ? asString(r.account.email) ?? asString(r.account.name) : null) ??
          (isRecord(r.user) ? asString(r.user.email) : null)
      )
      .find(Boolean) ?? null

  const extraUsage = parseAgyExtraUsage(roots)

  const collected: ParsedAgyBucketEntry[] = []
  const seenIds = new Set<string>()
  const pushEntry = (entry: ParsedAgyBucketEntry | null): void => {
    if (!entry) return
    if (seenIds.has(entry.bucket.id)) return
    seenIds.add(entry.bucket.id)
    collected.push(entry)
  }

  // 1. Grouped buckets: `command.data.groups[]` (real agy usage --json), `command.groups[]`, `data.groups[]`, `groups[]`
  for (const root of [commandDataObj, commandObj, topDataObj, parsed]) {
    if (!root || !Array.isArray(root.groups)) continue
    for (const rawGroup of root.groups) {
      if (!isRecord(rawGroup)) continue
      const gName = asString(rawGroup.name) ?? asString(rawGroup.title) ?? null
      const list = Array.isArray(rawGroup.buckets)
        ? rawGroup.buckets
        : Array.isArray(rawGroup.quotas)
          ? rawGroup.quotas
          : Array.isArray(rawGroup.models)
            ? rawGroup.models
            : []
      for (let i = 0; i < list.length; i++) {
        pushEntry(parseSingleAgyBucket(list[i], gName, i))
      }
    }
  }

  // 2. Flat arrays: `command.buckets[]` (Orca), `command.data.buckets[]`, top-level `buckets[]`, `models[]`, `quotas[]`
  for (const root of [commandObj, commandDataObj, topDataObj, parsed]) {
    if (!root) continue
    for (const key of ['buckets', 'models', 'quotas'] as const) {
      const arr = root[key]
      if (!Array.isArray(arr)) continue
      for (let i = 0; i < arr.length; i++) {
        pushEntry(parseSingleAgyBucket(arr[i], null, i))
      }
    }
  }

  // 3. Fallback TSV parsing from `response` string if structured buckets were absent
  if (collected.length === 0 && typeof parsed.response === 'string') {
    for (const entry of parseAgyResponseTsvFallback(parsed.response)) {
      pushEntry(entry)
    }
  }

  const buckets = collected.map((c) => c.bucket)
  const active = collected.filter((c) => !c.bucket.disabled)

  const sessionCandidates = active.filter(
    (c) =>
      c.bucket.windowName === '5h' ||
      (c.bucket.windowName === null && (c.bucket.windowMinutes === null || c.bucket.windowMinutes === undefined || c.bucket.windowMinutes < 24 * 60))
  )
  const weeklyCandidates = active.filter(
    (c) =>
      c.bucket.windowName === 'weekly' ||
      (c.bucket.windowMinutes !== null &&
        c.bucket.windowMinutes !== undefined &&
        c.bucket.windowMinutes >= 24 * 60)
  )

  const worstSession =
    pickWorstBucket(sessionCandidates) ??
    (weeklyCandidates.length === 0 ? pickWorstBucket(active) : null)
  const worstWeekly = pickWorstBucket(weeklyCandidates)

  const session: QuotaWindow | null = worstSession
    ? {
        usedPercent: worstSession.bucket.usedPercent,
        windowMinutes: worstSession.bucket.windowMinutes ?? 300,
        resetsAt: worstSession.bucket.resetsAt,
        resetDescription: worstSession.description,
        label: worstSession.bucket.group ?? worstSession.bucket.name
      }
    : null

  const weekly: QuotaWindow | null = worstWeekly
    ? {
        usedPercent: worstWeekly.bucket.usedPercent,
        windowMinutes: worstWeekly.bucket.windowMinutes ?? 10080,
        resetsAt: worstWeekly.bucket.resetsAt,
        resetDescription: worstWeekly.description,
        label: worstWeekly.bucket.group ?? worstWeekly.bucket.name
      }
    : null

  if (!session && !weekly && buckets.length === 0 && !extraUsage) {
    return {
      provider: 'antigravity',
      status: 'error',
      planType,
      accountLabel,
      session: null,
      weekly: null,
      buckets: undefined,
      extraUsage: null,
      updatedAt: null,
      lastCheckedAt: now,
      error: 'Antigravity usage payload contained no quota buckets',
      stale: false,
      source: 'cli',
      failureKind: 'parse',
      retryAtMs: null
    }
  }

  return {
    provider: 'antigravity',
    status: 'ok',
    planType,
    accountLabel,
    session,
    weekly,
    buckets: buckets.length > 0 ? buckets : undefined,
    extraUsage,
    updatedAt: now,
    lastCheckedAt: now,
    error: null,
    stale: false,
    source: 'cli',
    failureKind: null,
    retryAtMs: null
  }
}

// ─── Stale-While-Error Retention & Window Pruning ──────────────────────────

function pruneExpiredWindow(window: QuotaWindow | null, now: number): QuotaWindow | null {
  if (!window) return null
  if (window.resetsAt !== null && window.resetsAt <= now) return null
  return window
}

function pruneExpiredBuckets(
  buckets: QuotaBucket[] | undefined,
  now: number
): QuotaBucket[] | undefined {
  if (!buckets || buckets.length === 0) return undefined
  const active = buckets.filter((b) => b.resetsAt === null || b.resetsAt > now)
  return active.length > 0 ? active : undefined
}

function hasQuotaData(snapshot: ProviderQuotaSnapshot): boolean {
  return Boolean(
    snapshot.session ||
      snapshot.weekly ||
      (snapshot.buckets && snapshot.buckets.length > 0) ||
      snapshot.extraUsage
  )
}

/**
 * Orca-style stale-while-error merger:
 * - Fresh `ok` replaces previous cleanly (`stale: false`).
 * - Hard unavailable states (`usage-unavailable`, `missing-credentials`, `cli-unavailable`) do NOT retain stale bars.
 * - Transient `error` preserves last good windows for 30m (`1_800_000 ms`); `rate-limited` preserves for 24h (`86_400_000 ms`).
 * - Automatically prunes any individual window/bucket whose `resetsAt !== null && resetsAt <= now`.
 */
export function mergeQuotaWithPrevious(
  prev: ProviderQuotaSnapshot | null | undefined,
  next: ProviderQuotaSnapshot,
  now: number = Date.now()
): ProviderQuotaSnapshot {
  if (next.status === 'ok') {
    return {
      ...next,
      stale: false
    }
  }

  if (
    next.status === 'unavailable' ||
    next.failureKind === 'usage-unavailable' ||
    next.failureKind === 'missing-credentials' ||
    next.failureKind === 'cli-unavailable'
  ) {
    return {
      ...next,
      stale: false
    }
  }

  if (!prev || prev.updatedAt === null || !hasQuotaData(prev)) {
    return {
      ...next,
      stale: false
    }
  }

  if (next.status === 'fetching') {
    const session = pruneExpiredWindow(prev.session, now)
    const weekly = pruneExpiredWindow(prev.weekly, now)
    const buckets = pruneExpiredBuckets(prev.buckets, now)
    const extraUsage =
      prev.extraUsage && (!prev.extraUsage.resetsAt || prev.extraUsage.resetsAt > now)
        ? prev.extraUsage
        : null
    if (!session && !weekly && !buckets && !extraUsage) {
      return { ...next, stale: false }
    }
    return {
      ...prev,
      status: 'fetching',
      session,
      weekly,
      buckets,
      extraUsage,
      error: prev.error
    }
  }

  if (next.status !== 'error') {
    return { ...next, stale: false }
  }

  const retentionMs =
    next.failureKind === 'rate-limited'
      ? QUOTA_STALE_RATE_LIMIT_TTL_MS
      : QUOTA_STALE_TRANSIENT_TTL_MS

  if (now - prev.updatedAt > retentionMs) {
    return {
      ...next,
      stale: false
    }
  }

  const session = pruneExpiredWindow(prev.session, now)
  const weekly = pruneExpiredWindow(prev.weekly, now)
  const buckets = pruneExpiredBuckets(prev.buckets, now)
  const extraUsage =
    prev.extraUsage && (!prev.extraUsage.resetsAt || prev.extraUsage.resetsAt > now)
      ? prev.extraUsage
      : null

  if (!session && !weekly && !buckets && !extraUsage) {
    return {
      ...next,
      stale: false
    }
  }

  return {
    ...next,
    status: 'error',
    planType: next.planType ?? prev.planType ?? null,
    accountLabel: next.accountLabel ?? prev.accountLabel ?? null,
    session,
    weekly,
    buckets,
    extraUsage,
    updatedAt: prev.updatedAt,
    lastCheckedAt: next.lastCheckedAt ?? now,
    error: next.error,
    stale: true,
    source: prev.source ?? next.source ?? null
  }
}

// ─── QuotaManager Service ──────────────────────────────────────────────────

export interface QuotaManagerOptions {
  getSettings: () => AppSettings
  isWindowActive: () => boolean
  getActiveCodexHomeDir?: () => string | null
  getActiveAgyIsolation?: () => Pick<AgentRuntimeIsolation, 'agyGeminiDir' | 'agyAppDataDirName'> | null
  readExternalQuota?: (provider: ExternalAgent) => Promise<ProviderQuotaSnapshot>
  readCodexRateLimits?: () => Promise<CodexRateLimitsRpcResult>
  probeAgyUsage?: (options?: AgyUsageProbeOptions) => Promise<AgyUsageProbeResult>
  clearAgyUsageCache?: () => void
  fetchImpl?: typeof fetch
  now?: () => number
  pollIntervalMs?: number
  initialDelayMs?: number
  focusThrottleMs?: number
}

export class QuotaManager {
  private readonly getSettings: () => AppSettings
  private readonly isWindowActive: () => boolean
  private readonly getActiveCodexHomeDir?: () => string | null
  private readonly getActiveAgyIsolation?: () => Pick<
    AgentRuntimeIsolation,
    'agyGeminiDir' | 'agyAppDataDirName'
  > | null
  private readonly readExternalQuota?: QuotaManagerOptions['readExternalQuota']
  private readonly readCodexRateLimits?: () => Promise<CodexRateLimitsRpcResult>
  private readonly probeAgyUsage?: (options?: AgyUsageProbeOptions) => Promise<AgyUsageProbeResult>
  private readonly clearAgyUsageCache?: () => void
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly pollIntervalMs: number
  private readonly initialDelayMs: number
  private readonly focusThrottleMs: number

  private readonly snapshots: QuotaSummaryState['providers'] = {
    codex: createIdleQuotaSnapshot('codex'),
    antigravity: createIdleQuotaSnapshot('antigravity')
  }
  private readonly failureStreak: Partial<Record<AgentKind, number>> = {}
  private readonly backoffUntilMs: Partial<Record<AgentKind, number>> = {}
  private readonly inFlight: Partial<Record<AgentKind, Promise<ProviderQuotaSnapshot>>> = {}
  private readonly listeners = new Set<(state: QuotaSummaryState) => void>()

  private lastCodexAccount: Record<string, unknown> | null = null
  private agyLaneAbortController: AbortController | null = null
  private agyLaneTail: Promise<void> = Promise.resolve()
  private initialTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private started = false
  private disposed = false
  private spaceGeneration = 0
  private readonly providerGeneration: Partial<Record<AgentKind, number>> = {}

  constructor(options: QuotaManagerOptions) {
    this.getSettings = options.getSettings
    this.isWindowActive = options.isWindowActive
    this.getActiveCodexHomeDir = options.getActiveCodexHomeDir
    this.getActiveAgyIsolation = options.getActiveAgyIsolation
    this.readExternalQuota = options.readExternalQuota
    this.readCodexRateLimits = options.readCodexRateLimits
    this.probeAgyUsage = options.probeAgyUsage
    this.clearAgyUsageCache = options.clearAgyUsageCache
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
    this.pollIntervalMs = Math.max(30_000, options.pollIntervalMs ?? QUOTA_POLL_INTERVAL_MS)
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? QUOTA_INITIAL_DELAY_MS)
    this.focusThrottleMs = Math.max(1_000, options.focusThrottleMs ?? QUOTA_FOCUS_THROTTLE_MS)
  }

  private providers(): AgentKind[] {
    return configuredAgents(this.getSettings().enabledAgents).filter(
      (kind) => isDedicatedProvider(kind) || this.readExternalQuota
    )
  }

  public getState(): QuotaSummaryState {
    const enabled = this.getSettings().enabledAgents
    const timestamps = this.providers().filter(p => agentEnabled(enabled, p))
      .map(p => this.snapshots[p]?.updatedAt).filter((t): t is number => typeof t === 'number')
    return {
      providers: structuredClone(this.snapshots),
      updatedAt: timestamps.length > 0 ? Math.max(...timestamps) : null
    }
  }

  public subscribe(cb: (state: QuotaSummaryState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emit(): void {
    if (this.disposed || this.listeners.size === 0) return
    const state = this.getState()
    for (const cb of this.listeners) {
      try {
        cb(state)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  public start(): void {
    if (this.disposed || this.started) return
    this.started = true

    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      if (this.disposed) return
      void this.refresh({ force: false }).catch(() => undefined)
    }, this.initialDelayMs)
    this.initialTimer.unref?.()

    this.pollTimer = setInterval(() => {
      if (this.disposed) return
      if (!this.isWindowActive()) return
      void this.refresh({ force: false }).catch(() => undefined)
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.agyLaneAbortController) {
      this.agyLaneAbortController.abort()
      this.agyLaneAbortController = null
    }
    this.listeners.clear()
  }

  public async refreshOnWindowFocus(): Promise<QuotaSummaryState> {
    if (this.disposed) return this.getState()
    const now = this.now()
    const settings = this.getSettings()
    const dueProviders = this.providers().filter((provider) => {
      if (!agentEnabled(settings.enabledAgents, provider)) return false
      const lastChecked = this.snapshots[provider]?.lastCheckedAt ?? null
      if (lastChecked !== null && now - lastChecked < this.focusThrottleMs) {
        return false
      }
      if ((this.backoffUntilMs[provider] ?? 0) > now) {
        return false
      }
      return true
    })

    if (dueProviders.length === 0) {
      return this.getState()
    }

    await Promise.allSettled(
      dueProviders.map((provider) => this.refreshProvider(provider, { force: false }))
    )
    return this.getState()
  }

  public async refresh(options: RefreshQuotaOptions = {}): Promise<QuotaSummaryState> {
    if (this.disposed) return this.getState()
    const force = Boolean(options.force)
    const settings = this.getSettings()
    const targets = this.providers().filter(p => !options.provider || p === options.provider)

    const runnable = targets.filter((provider) => {
      if (!agentEnabled(settings.enabledAgents, provider)) {
        return Boolean(options.provider && force && isDedicatedProvider(provider))
      }
      return true
    })

    await Promise.allSettled(
      runnable.map((provider) => this.refreshProvider(provider, { force }))
    )
    return this.getState()
  }

  public ingestCodexRateLimitNotification(payload: Record<string, unknown>): void {
    if (this.disposed) return
    const now = this.now()
    const prev = this.snapshots.codex
    const parsed = parseCodexRpcQuota(
      {
        account: this.lastCodexAccount,
        rateLimits: payload
      },
      { now, source: 'live-session' }
    )
    if (parsed.status !== 'ok') return

    const merged: ProviderQuotaSnapshot = {
      ...parsed,
      planType: parsed.planType ?? prev.planType ?? null,
      accountLabel: parsed.accountLabel ?? prev.accountLabel ?? null,
      stale: false
    }
    this.snapshots.codex = merged
    this.failureStreak.codex = 0
    this.backoffUntilMs.codex = 0
    this.emit()
  }

  public ingestExternalQuota(snapshot: ProviderQuotaSnapshot): void {
    const { provider } = snapshot
    if (this.disposed || isDedicatedProvider(provider) || !agentEnabled(this.getSettings().enabledAgents, provider)) return
    this.snapshots[provider] = snapshot
    this.failureStreak[provider] = 0
    this.backoffUntilMs[provider] = 0
    this.emit()
  }

  public onAgentsChanged(previous: AppSettings): void {
    const current = this.getSettings()
    const providers = new Set([...configuredAgents(previous.enabledAgents), ...this.providers()])
    for (const provider of providers) {
      const enabled = agentEnabled(current.enabledAgents, provider)
      if (enabled === agentEnabled(previous.enabledAgents, provider)) continue
      this.resetProvider(provider)
      if (enabled && this.started) void this.refresh({ provider, force: true })
    }
    this.emit()
  }

  private resetProvider(provider: AgentKind): void {
    this.providerGeneration[provider] = (this.providerGeneration[provider] ?? 0) + 1
    delete this.inFlight[provider]
    delete this.failureStreak[provider]
    delete this.backoffUntilMs[provider]
    if (isDedicatedProvider(provider)) this.snapshots[provider] = createIdleQuotaSnapshot(provider)
    else delete this.snapshots[provider]
  }

  public onSpaceChanged(): void {
    if (this.disposed) return
    this.spaceGeneration += 1
    this.lastCodexAccount = null
    this.clearAgyUsageCache?.()
    if (this.agyLaneAbortController) {
      this.agyLaneAbortController.abort()
      this.agyLaneAbortController = null
    }
    for (const provider of this.providers()) this.resetProvider(provider)
    this.emit()
    if (this.started) {
      void this.refresh({ force: true }).catch(() => undefined)
    }
  }

  /**
   * Resets cached quota state for a single provider after switching its active account,
   * leaving the other provider's snapshot untouched.
   */
  public onAccountChanged(provider: AgentProvider): void {
    if (this.disposed) return
    if (provider === 'codex') {
      this.lastCodexAccount = null
    } else if (provider === 'antigravity') {
      this.clearAgyUsageCache?.()
      if (this.agyLaneAbortController) {
        this.agyLaneAbortController.abort()
        this.agyLaneAbortController = null
      }
    }
    this.resetProvider(provider)
    this.emit()
    if (this.started) {
      void this.refresh({ provider, force: true }).catch(() => undefined)
    }
  }

  private async refreshProvider(
    provider: AgentKind,
    options: { force: boolean }
  ): Promise<ProviderQuotaSnapshot> {
    const existing = this.inFlight[provider]
    if (existing) return existing

    const now = this.now()
    if (!options.force && (this.backoffUntilMs[provider] ?? 0) > now) {
      return this.snapshots[provider] ?? createIdleQuotaSnapshot(provider)
    }

    const prev = this.snapshots[provider] ?? createIdleQuotaSnapshot(provider)
    if (!hasQuotaData(prev)) {
      this.snapshots[provider] = {
        ...prev,
        status: 'fetching',
        error: null
      }
      this.emit()
    }

    const gen = this.spaceGeneration
    const providerGen = this.providerGeneration[provider] ?? 0
    const task = (
      provider === 'codex'
        ? this.fetchCodexSnapshot()
        : provider === 'antigravity'
          ? this.enqueueAntigravityFetch(options.force, gen, providerGen)
          : this.readExternalQuota!(provider)
    )
      .then((rawNext) => {
        if (this.disposed || gen !== this.spaceGeneration || providerGen !== (this.providerGeneration[provider] ?? 0)) {
          return this.snapshots[provider] ?? createIdleQuotaSnapshot(provider)
        }
        const finishedNow = this.now()
        const current = this.snapshots[provider]
        const latestPrev = current && hasQuotaData(current) ? current : prev
        const finalSnap = this.applyFailurePolicyAndMerge(provider, latestPrev, rawNext, finishedNow)
        this.snapshots[provider] = finalSnap
        this.emit()
        return finalSnap
      })
      .catch((err) => {
        if (this.disposed || gen !== this.spaceGeneration || providerGen !== (this.providerGeneration[provider] ?? 0)) {
          return this.snapshots[provider] ?? createIdleQuotaSnapshot(provider)
        }
        const finishedNow = this.now()
        const current = this.snapshots[provider]
        const latestPrev = current && hasQuotaData(current) ? current : prev
        const errSnap: ProviderQuotaSnapshot = {
          ...createIdleQuotaSnapshot(provider),
          status: 'error',
          lastCheckedAt: finishedNow,
          error: err instanceof Error ? err.message : String(err),
          failureKind: 'unknown'
        }
        const finalSnap = this.applyFailurePolicyAndMerge(provider, latestPrev, errSnap, finishedNow)
        this.snapshots[provider] = finalSnap
        this.emit()
        return finalSnap
      })
      .finally(() => {
        if (this.inFlight[provider] === task) {
          delete this.inFlight[provider]
        }
      })

    this.inFlight[provider] = task
    return task
  }

  private applyFailurePolicyAndMerge(
    provider: AgentKind,
    prev: ProviderQuotaSnapshot,
    next: ProviderQuotaSnapshot,
    now: number
  ): ProviderQuotaSnapshot {
    if (next.status === 'ok' || next.status === 'unavailable') {
      this.failureStreak[provider] = 0
      this.backoffUntilMs[provider] = 0
      return mergeQuotaWithPrevious(prev, { ...next, retryAtMs: null }, now)
    }

    if (next.status === 'error') {
      const nextStreak = Math.min(QUOTA_BACKOFF_MAX_STREAK, (this.failureStreak[provider] ?? 0) + 1)
      this.failureStreak[provider] = nextStreak
      const expBackoffUntil = now + computeFailureBackoffMs(nextStreak)
      const explicitRetry =
        typeof next.retryAtMs === 'number' && next.retryAtMs > now ? next.retryAtMs : 0
      const retryAtMs = Math.max(expBackoffUntil, explicitRetry)
      this.backoffUntilMs[provider] = retryAtMs
      return mergeQuotaWithPrevious(prev, { ...next, retryAtMs }, now)
    }

    return mergeQuotaWithPrevious(prev, next, now)
  }

  private async fetchCodexSnapshot(): Promise<ProviderQuotaSnapshot> {
    const now = this.now()
    let rpcError: string | null = null

    // Source 1 (Primary): codex app-server JSON-RPC (`account/read` + `account/rateLimits/read`)
    if (this.readCodexRateLimits && (!this.getActiveCodexHomeDir || this.getActiveCodexHomeDir())) {
      try {
        const rpcRes = await this.readCodexRateLimits()
        if (rpcRes.account) {
          this.lastCodexAccount = rpcRes.account
        }
        const parsed = parseCodexRpcQuota(rpcRes, { now, source: 'rpc' })
        if (parsed.status === 'ok') {
          return parsed
        }
        if (parsed.status === 'unavailable' && parsed.failureKind === 'usage-unavailable') {
          return parsed
        }
        rpcError = parsed.error
      } catch (err) {
        rpcError = err instanceof Error ? err.message : String(err)
      }
    }

    // Source 2 (Fallback): Direct ChatGPT WHAM HTTP (`https://chatgpt.com/backend-api/wham/usage`)
    return this.fetchCodexWhamHttp(rpcError)
  }

  private async fetchCodexWhamHttp(rpcError: string | null): Promise<ProviderQuotaSnapshot> {
    const now = this.now()
    const creds = await readCodexAuthCredentials({ codexHomeDir: this.getActiveCodexHomeDir?.() ?? null })

    if (creds.authType === 'apiKey') {
      return {
        ...createIdleQuotaSnapshot('codex'),
        status: 'unavailable',
        accountLabel: 'API Key',
        lastCheckedAt: now,
        error: 'Quota tracking is unavailable when authenticated with an OpenAI API key',
        source: 'oauth',
        failureKind: 'usage-unavailable'
      }
    }

    if (!creds.accessToken) {
      return {
        ...createIdleQuotaSnapshot('codex'),
        status: 'unavailable',
        accountLabel: creds.accountLabel,
        lastCheckedAt: now,
        error: creds.missing
          ? rpcError || 'Codex is not signed in (auth.json not found)'
          : rpcError || 'Codex OAuth access token not found',
        source: 'oauth',
        failureKind: 'missing-credentials'
      }
    }

    if (isJwtExpired(creds.accessToken, now)) {
      return {
        ...createIdleQuotaSnapshot('codex'),
        status: 'error',
        accountLabel: creds.accountLabel,
        lastCheckedAt: now,
        error: 'Codex access token expired; sign in again or start a turn to refresh',
        source: 'oauth',
        failureKind: 'stale-token'
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CODEX_HTTP_TIMEOUT_MS)
    timer.unref?.()

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${creds.accessToken}`,
        'User-Agent': 'codex-cli',
        'OpenAI-Beta': 'codex-1',
        originator: 'Codex Desktop',
        Accept: 'application/json'
      }
      if (creds.accountId) {
        headers['ChatGPT-Account-Id'] = creds.accountId
      }

      const res = await this.fetchImpl(CODEX_WHAM_USAGE_URL, {
        method: 'GET',
        headers,
        signal: controller.signal
      })

      if (res.status === 429) {
        const retryAtMs = parseRetryAfterMs(res.headers.get('retry-after'), now)
        return {
          ...createIdleQuotaSnapshot('codex'),
          status: 'error',
          accountLabel: creds.accountLabel,
          lastCheckedAt: now,
          error: 'Codex quota request was rate-limited (HTTP 429)',
          source: 'oauth',
          failureKind: 'rate-limited',
          retryAtMs
        }
      }

      if (res.status === 401 || res.status === 403) {
        return {
          ...createIdleQuotaSnapshot('codex'),
          status: 'error',
          accountLabel: creds.accountLabel,
          lastCheckedAt: now,
          error: `Codex authorization rejected (HTTP ${res.status})`,
          source: 'oauth',
          failureKind: 'stale-token'
        }
      }

      if (res.status >= 500) {
        return {
          ...createIdleQuotaSnapshot('codex'),
          status: 'error',
          accountLabel: creds.accountLabel,
          lastCheckedAt: now,
          error: `ChatGPT usage service error (HTTP ${res.status})`,
          source: 'oauth',
          failureKind: 'server'
        }
      }

      if (!res.ok) {
        return {
          ...createIdleQuotaSnapshot('codex'),
          status: 'error',
          accountLabel: creds.accountLabel,
          lastCheckedAt: now,
          error: `ChatGPT usage request failed (HTTP ${res.status})`,
          source: 'oauth',
          failureKind: 'unknown'
        }
      }

      const json = (await res.json()) as unknown
      return parseCodexWhamUsagePayload(json, {
        now: this.now(),
        accountLabel: creds.accountLabel
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const isTimeout =
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      return {
        ...createIdleQuotaSnapshot('codex'),
        status: 'error',
        accountLabel: creds.accountLabel,
        lastCheckedAt: this.now(),
        error: isTimeout ? 'Codex usage request timed out' : message,
        source: 'oauth',
        failureKind: 'network'
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Dedicated serialized CLI lane with its own AbortController so `agy` CLI
   * latency never blocks Codex quota polling.
   */
  private enqueueAntigravityFetch(
    force: boolean,
    gen: number,
    providerGen: number
  ): Promise<ProviderQuotaSnapshot> {
    const run = async (): Promise<ProviderQuotaSnapshot> => {
      const now = this.now()
      if (this.disposed || gen !== this.spaceGeneration || providerGen !== (this.providerGeneration.antigravity ?? 0)) {
        return createIdleQuotaSnapshot('antigravity')
      }
      if (!this.probeAgyUsage) {
        return {
          ...createIdleQuotaSnapshot('antigravity'),
          status: 'unavailable',
          lastCheckedAt: now,
          error: 'Antigravity usage probe is not configured',
          source: 'cli',
          failureKind: 'cli-unavailable'
        }
      }

      if (this.agyLaneAbortController) {
        this.agyLaneAbortController.abort()
      }
      const controller = new AbortController()
      this.agyLaneAbortController = controller

      try {
        const probe = await this.probeAgyUsage({
          force,
          isolation: this.getActiveAgyIsolation?.() ?? null,
          signal: controller.signal,
          allowPrintFallback: true
        })

        const checkedAt = this.now()
        if (probe.ok && probe.parsedJson !== null) {
          return parseAntigravityQuotaPayload(probe.parsedJson, { now: checkedAt })
        }

        const failureKind: QuotaFailureKind =
          probe.failureKind ?? (probe.parsedJson === null && probe.exitCode === 0 ? 'parse' : 'unknown')
        const unavailable =
          failureKind === 'cli-unavailable' || failureKind === 'missing-credentials'
        return {
          ...createIdleQuotaSnapshot('antigravity'),
          status: unavailable ? 'unavailable' : 'error',
          lastCheckedAt: checkedAt,
          error: probe.error || 'Failed to query Antigravity quota',
          source: 'cli',
          failureKind
        }
      } finally {
        if (this.agyLaneAbortController === controller) {
          this.agyLaneAbortController = null
        }
      }
    }

    const queued = this.agyLaneTail.then(run, run)
    this.agyLaneTail = queued.then(
      () => undefined,
      () => undefined
    )
    return queued
  }
}
