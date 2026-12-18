import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgyAcpAdapter, friendlyAgyToolTitle } from '../src/main/agents/agy-adapter.js'
import {
  CodexAppServerAdapter,
  formatMcpToolOutput,
  formatToolTitle
} from '../src/main/agents/codex-adapter.js'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import { ProviderManager } from '../src/main/agents/providers.js'
import {
  CODEX_WHAM_USAGE_URL,
  computeFailureBackoffMs,
  createIdleQuotaSnapshot,
  decodeJwtPayload,
  isJwtExpired,
  mergeQuotaWithPrevious,
  normalizeEpochMs,
  parseAntigravityQuotaPayload,
  parseCodexRpcQuota,
  parseCodexWhamUsagePayload,
  parseRetryAfterMs,
  QUOTA_STALE_RATE_LIMIT_TTL_MS,
  QUOTA_STALE_TRANSIENT_TTL_MS,
  QuotaManager
} from '../src/main/agents/quota.js'
import type { AgentAdapter, AgentSendTurnParams, BrowserMcpConfig } from '../src/main/agents/types.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { LazyTerminalManager } from '../src/main/terminal/pty-manager.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentModelCatalog,
  AppSettings,
  ProviderQuotaSnapshot
} from '../src/shared/types.js'

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

test('parseCodexRpcQuota parses dual windows, single weekly-only prolite tier, credits, and API-key rejection', () => {
  const now = Date.UTC(2026, 11, 9, 10, 0, 0)

  // 1. Standard dual-window response (5h primary + 7d secondary)
  const dual = parseCodexRpcQuota(
    {
      account: {
        account: { type: 'chatgpt', email: 'dev@example.com', planType: 'plus' }
      },
      rateLimits: {
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1796820000 },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1797200000 },
          credits: { hasCredits: true, unlimited: false, balance: '42.50' }
        }
      }
    },
    { now }
  )

  assert.equal(dual.status, 'ok')
  assert.equal(dual.source, 'rpc')
  assert.equal(dual.planType, 'plus')
  assert.equal(dual.accountLabel, 'dev@example.com')
  assert.equal(dual.session?.usedPercent, 34)
  assert.equal(dual.session?.windowMinutes, 300)
  assert.equal(dual.session?.resetsAt, 1796820000 * 1000)
  assert.equal(dual.weekly?.usedPercent, 12)
  assert.equal(dual.weekly?.windowMinutes, 10080)
  assert.equal(dual.weekly?.resetsAt, 1797200000 * 1000)
  assert.equal(dual.extraUsage?.enabled, true)
  assert.equal(dual.extraUsage?.balance, 42.5)
  assert.equal(dual.extraUsage?.unit, 'credits')

  // 2. Real codex-cli 0.173.0 weekly-only prolite response (`primary` = 10080m, `secondary` = null)
  const weeklyOnly = parseCodexRpcQuota(
    {
      account: {
        account: { type: 'chatgpt', email: 'pro@example.com', planType: 'prolite' }
      },
      rateLimits: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1796889436 },
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: '34701.7647560000' },
          planType: 'prolite'
        }
      }
    },
    { now }
  )

  assert.equal(weeklyOnly.status, 'ok')
  assert.equal(weeklyOnly.planType, 'prolite')
  assert.equal(weeklyOnly.session, null)
  assert.equal(weeklyOnly.weekly?.usedPercent, 100)
  assert.equal(weeklyOnly.weekly?.windowMinutes, 10080)
  assert.equal(weeklyOnly.weekly?.resetsAt, 1796889436 * 1000)
  assert.equal(weeklyOnly.extraUsage?.balance, 34701.764756)

  // 3. API-key authentication is cleanly rejected as unavailable / usage-unavailable
  const apiKey = parseCodexRpcQuota(
    {
      account: { account: { type: 'apiKey' } },
      rateLimits: null
    },
    { now }
  )

  assert.equal(apiKey.status, 'unavailable')
  assert.equal(apiKey.failureKind, 'usage-unavailable')
  assert.equal(apiKey.session, null)
  assert.equal(apiKey.weekly, null)
})

test('parseCodexWhamUsagePayload, JWT expiry checks, and Codex WHAM HTTP fallback work end-to-end', async () => {
  const now = Date.UTC(2026, 11, 9, 10, 0, 0)
  const wham = parseCodexWhamUsagePayload(
    {
      plan_type: 'pro',
      email: 'wham@example.com',
      rate_limit: {
        primary_window: {
          used_percent: 62,
          limit_window_seconds: 18000,
          reset_at: 1796820000
        },
        secondary_window: {
          used_percent: 25,
          limit_window_seconds: 604800,
          reset_at: '2026-12-16T00:00:00Z'
        }
      },
      spend_control: {
        individual_limit: {
          enabled: true,
          spent: 15,
          limit: 100,
          currency: 'USD',
          resets_at: 1798761600000
        }
      }
    },
    { now }
  )

  assert.equal(wham.status, 'ok')
  assert.equal(wham.source, 'oauth')
  assert.equal(wham.planType, 'pro')
  assert.equal(wham.accountLabel, 'wham@example.com')
  assert.equal(wham.session?.usedPercent, 62)
  assert.equal(wham.session?.windowMinutes, 300)
  assert.equal(wham.session?.resetsAt, 1796820000 * 1000)
  assert.equal(wham.weekly?.usedPercent, 25)
  assert.equal(wham.weekly?.windowMinutes, 10080)
  assert.equal(wham.weekly?.resetsAt, Date.parse('2026-12-16T00:00:00Z'))
  assert.equal(wham.extraUsage?.enabled, true)
  assert.equal(wham.extraUsage?.spent, 15)
  assert.equal(wham.extraUsage?.spendLimit, 100)
  assert.equal(wham.extraUsage?.spentPercent, 15)
  assert.equal(wham.extraUsage?.currencyCode, 'USD')
  assert.equal(wham.extraUsage?.resetsAt, 1798761600000)

  // JWT helper checks
  const validJwt = makeFakeJwt({ exp: Math.floor((now + 3600_000) / 1000), email: 'jwt@example.com' })
  const expiredJwt = makeFakeJwt({ exp: Math.floor((now - 60_000) / 1000), email: 'old@example.com' })
  assert.equal(decodeJwtPayload(validJwt)?.email, 'jwt@example.com')
  assert.equal(isJwtExpired(validJwt, now), false)
  assert.equal(isJwtExpired(expiredJwt, now), true)
  assert.equal(normalizeEpochMs(0), null)
  assert.equal(normalizeEpochMs('1970-01-01T00:00:00Z'), null)

  // QuotaManager Source 1 (RPC failure) -> Source 2 (WHAM HTTP fallback) with exact headers
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-quota-wham-'))
  try {
    const codexHome = path.join(dir, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: validJwt,
          account_id: 'acct-123'
        }
      }),
      'utf8'
    )

    const fetchedRequests: Array<{ url: string; headers: Record<string, string> }> = []
    const fakeFetch: typeof fetch = async (input, init) => {
      fetchedRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>
      })
      return new Response(
        JSON.stringify({
          plan_type: 'team',
          rate_limit: {
            primary_window: { used_percent: 48, limit_window_seconds: 18000, reset_at: Math.floor((now + 7200_000) / 1000) }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    const qm = new QuotaManager({
      getSettings: () => DEFAULT_APP_SETTINGS,
      isWindowActive: () => true,
      getActiveCodexHomeDir: () => codexHome,
      readCodexRateLimits: async () => {
        throw new Error('codex binary unavailable')
      },
      fetchImpl: fakeFetch,
      homeDir: dir,
      now: () => now
    })

    const state = await qm.refresh({ provider: 'codex', force: true })
    assert.equal(state.providers.codex.status, 'ok')
    assert.equal(state.providers.codex.source, 'oauth')
    assert.equal(state.providers.codex.planType, 'team')
    assert.equal(state.providers.codex.accountLabel, 'jwt@example.com')
    assert.equal(state.providers.codex.session?.usedPercent, 48)
    assert.equal(fetchedRequests.length, 1)
    assert.equal(fetchedRequests[0]?.url, CODEX_WHAM_USAGE_URL)
    assert.equal(fetchedRequests[0]?.headers.Authorization, `Bearer ${validJwt}`)
    assert.equal(fetchedRequests[0]?.headers['ChatGPT-Account-Id'], 'acct-123')
    assert.equal(fetchedRequests[0]?.headers['User-Agent'], 'codex-cli')
    assert.equal(fetchedRequests[0]?.headers['OpenAI-Beta'], 'codex-1')
    assert.equal(fetchedRequests[0]?.headers.originator, 'Codex Desktop')

    // Expired JWT locally fails with stale-token without calling fetch
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: expiredJwt, account_id: 'acct-123' } }),
      'utf8'
    )
    const staleState = await qm.refresh({ provider: 'codex', force: true })
    assert.equal(staleState.providers.codex.status, 'error')
    assert.equal(staleState.providers.codex.failureKind, 'stale-token')
    assert.equal(staleState.providers.codex.stale, true, 'should retain prior good session while stale')
    assert.equal(staleState.providers.codex.session?.usedPercent, 48)
    assert.equal(fetchedRequests.length, 1, 'expired JWT must not trigger network call')
    qm.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseAntigravityQuotaPayload handles real agy usage --json groups and Orca command.buckets schemas', () => {
  const now = Date.UTC(2026, 11, 9, 10, 0, 0)

  // 1. Real `agy usage --json` schema (`command.data.groups[].buckets[]`)
  const realAgy = parseAntigravityQuotaPayload(
    {
      conversation_id: '',
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t70%\t2026-12-13T12:04:32Z\n',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  description: 'Fully refresh in 4 days',
                  window: 'weekly',
                  remaining_fraction: 0.7006849,
                  reset_time: '2026-12-13T12:04:32Z'
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  description: 'Fully refresh in 4 hours',
                  window: '5h',
                  remaining_fraction: 0.9863868,
                  reset_time: '2026-12-09T11:39:37Z'
                }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z'
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.2,
                  reset_time: '2026-12-09T12:00:00Z'
                }
              ]
            }
          ]
        }
      }
    },
    { now }
  )

  assert.equal(realAgy.status, 'ok')
  assert.equal(realAgy.source, 'cli')
  assert.equal(realAgy.buckets?.length, 4)
  // Gemini buckets are prioritized over 3p buckets for session/weekly summary
  assert.equal(realAgy.session?.usedPercent, 1)
  assert.equal(realAgy.session?.windowMinutes, 300)
  assert.equal(realAgy.session?.resetsAt, Date.parse('2026-12-09T11:39:37Z'))
  assert.equal(realAgy.weekly?.usedPercent, 30)
  assert.equal(realAgy.weekly?.windowMinutes, 10080)
  assert.equal(realAgy.weekly?.resetsAt, Date.parse('2026-12-13T12:04:32Z'))
  // Epoch 0 sentinel normalizes cleanly to null
  const thirdPartyWeekly = realAgy.buckets?.find((b) => b.id === '3p-weekly')
  assert.equal(thirdPartyWeekly?.resetsAt, null)
  assert.equal(thirdPartyWeekly?.usedPercent, 0)

  // 2. Orca `agy -p /usage --output-format json` (`command.buckets[]` + disabled + plan/email/credits)
  const orcaAgy = parseAntigravityQuotaPayload(
    {
      status: 'SUCCESS',
      command: {
        plan: 'Ultra',
        email: 'agy@example.com',
        ai_credits: { balance: 1200, enabled: true },
        buckets: [
          {
            id: 'gemini-pro-5h',
            name: 'Gemini 3.1 Pro',
            window: '5h',
            remaining_fraction: 0.35,
            reset_time: '2026-12-09T13:00:00Z'
          },
          {
            id: 'gemini-disabled',
            name: 'Gemini Disabled',
            window: '5h',
            remaining_fraction: 0,
            disabled: true,
            reset_time: '2026-12-09T13:00:00Z'
          },
          {
            id: 'claude-5h',
            name: 'Claude Sonnet',
            window: '5h',
            used_percent: 88,
            reset_time: '2026-12-09T12:30:00Z'
          }
        ]
      }
    },
    { now }
  )

  assert.equal(orcaAgy.status, 'ok')
  assert.equal(orcaAgy.planType, 'Ultra')
  assert.equal(orcaAgy.accountLabel, 'agy@example.com')
  assert.equal(orcaAgy.extraUsage?.balance, 1200)
  assert.equal(orcaAgy.extraUsage?.unit, 'credits')
  assert.equal(orcaAgy.session?.usedPercent, 65, 'disabled Gemini bucket must be ignored')
  assert.equal(orcaAgy.weekly, null)

  // 3. Fallback to non-Gemini buckets when no Gemini buckets exist
  const nonGemini = parseAntigravityQuotaPayload(
    {
      models: [
        { modelId: 'claude-sonnet', remainingFraction: 0.25, resetTime: '2026-12-09T14:00:00Z', window: '5h' },
        { modelId: 'gpt-5', usedPercent: 92, resetsAt: '2026-12-09T15:00:00Z', window: '5h' }
      ]
    },
    { now }
  )
  assert.equal(nonGemini.status, 'ok')
  assert.equal(nonGemini.session?.usedPercent, 92)
})

test('mergeQuotaWithPrevious enforces 30m/24h stale retention and prunes expired windows/buckets', () => {
  const t0 = Date.UTC(2026, 11, 9, 10, 0, 0)
  const prev: ProviderQuotaSnapshot = {
    ...createIdleQuotaSnapshot('codex'),
    status: 'ok',
    planType: 'plus',
    accountLabel: 'dev@example.com',
    session: { usedPercent: 75, windowMinutes: 300, resetsAt: t0 + 10 * 60_000 },
    weekly: { usedPercent: 40, windowMinutes: 10080, resetsAt: t0 + 48 * 3600_000 },
    buckets: [
      { id: 'b-soon', name: 'Soon', usedPercent: 80, resetsAt: t0 + 10 * 60_000 },
      { id: 'b-later', name: 'Later', usedPercent: 30, resetsAt: t0 + 48 * 3600_000 }
    ],
    updatedAt: t0,
    lastCheckedAt: t0,
    source: 'rpc'
  }

  // 1. Transient error at t0 + 15m (within 30m TTL): expired session & b-soon pruned, weekly & b-later retained
  const errAt15m: ProviderQuotaSnapshot = {
    ...createIdleQuotaSnapshot('codex'),
    status: 'error',
    lastCheckedAt: t0 + 15 * 60_000,
    error: 'Network timeout',
    failureKind: 'network'
  }
  const merged15 = mergeQuotaWithPrevious(prev, errAt15m, t0 + 15 * 60_000)
  assert.equal(merged15.status, 'error')
  assert.equal(merged15.stale, true)
  assert.equal(merged15.error, 'Network timeout')
  assert.equal(merged15.session, null, 'expired session window must be pruned')
  assert.equal(merged15.weekly?.usedPercent, 40)
  assert.deepEqual(
    merged15.buckets?.map((b) => b.id),
    ['b-later']
  )

  // 2. Transient error past 30m TTL drops stale data completely
  const merged35 = mergeQuotaWithPrevious(
    prev,
    { ...errAt15m, lastCheckedAt: t0 + QUOTA_STALE_TRANSIENT_TTL_MS + 1000 },
    t0 + QUOTA_STALE_TRANSIENT_TTL_MS + 1000
  )
  assert.equal(merged35.stale, false)
  assert.equal(merged35.weekly, null)
  assert.equal(merged35.buckets, undefined)

  // 3. Rate-limited error retains non-expired windows up to 24h, expires past 24h
  const rlErr: ProviderQuotaSnapshot = {
    ...createIdleQuotaSnapshot('codex'),
    status: 'error',
    lastCheckedAt: t0 + 12 * 3600_000,
    error: 'HTTP 429',
    failureKind: 'rate-limited'
  }
  const mergedRl12h = mergeQuotaWithPrevious(prev, rlErr, t0 + 12 * 3600_000)
  assert.equal(mergedRl12h.stale, true)
  assert.equal(mergedRl12h.session, null)
  assert.equal(mergedRl12h.weekly?.usedPercent, 40)

  const mergedRl25h = mergeQuotaWithPrevious(
    prev,
    { ...rlErr, lastCheckedAt: t0 + QUOTA_STALE_RATE_LIMIT_TTL_MS + 1000 },
    t0 + QUOTA_STALE_RATE_LIMIT_TTL_MS + 1000
  )
  assert.equal(mergedRl25h.stale, false)
  assert.equal(mergedRl25h.weekly, null)

  // 4. Hard unavailable (e.g. switched to API key) never retains stale bars
  const mergedUnavail = mergeQuotaWithPrevious(
    prev,
    {
      ...createIdleQuotaSnapshot('codex'),
      status: 'unavailable',
      lastCheckedAt: t0 + 5_000,
      error: 'API key auth',
      failureKind: 'usage-unavailable'
    },
    t0 + 5_000
  )
  assert.equal(mergedUnavail.stale, false)
  assert.equal(mergedUnavail.weekly, null)
})

test('QuotaManager backoff, Retry-After cooldown, focus throttle, live notifications, and onSpaceChanged', async () => {
  // Exponential backoff progression (capped at 15m, streak capped at 8)
  assert.equal(computeFailureBackoffMs(0), 0)
  assert.equal(computeFailureBackoffMs(1), 30_000)
  assert.equal(computeFailureBackoffMs(2), 60_000)
  assert.equal(computeFailureBackoffMs(3), 120_000)
  assert.equal(computeFailureBackoffMs(4), 240_000)
  assert.equal(computeFailureBackoffMs(5), 480_000)
  assert.equal(computeFailureBackoffMs(6), 900_000)
  assert.equal(computeFailureBackoffMs(8), 900_000)
  assert.equal(computeFailureBackoffMs(20), 900_000)

  let fakeNow = Date.UTC(2026, 11, 9, 10, 0, 0)
  assert.equal(parseRetryAfterMs('120', fakeNow), fakeNow + 120_000)
  assert.equal(
    parseRetryAfterMs('Wed, 09 Dec 2026 10:05:00 GMT', fakeNow),
    Date.UTC(2026, 11, 9, 10, 5, 0)
  )

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-quota-mgr-'))
  try {
    const codexHome = path.join(dir, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const validJwt = makeFakeJwt({ exp: Math.floor((fakeNow + 7200_000) / 1000) })
    await writeFile(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: validJwt, account_id: 'acct-1' } }),
      'utf8'
    )

    let httpCalls = 0
    let agyCalls = 0
    let nextHttpStatus = 429

    const qm = new QuotaManager({
      getSettings: () => DEFAULT_APP_SETTINGS,
      isWindowActive: () => true,
      getActiveCodexHomeDir: () => codexHome,
      readCodexRateLimits: async () => {
        throw new Error('rpc offline')
      },
      fetchImpl: async () => {
        httpCalls += 1
        if (nextHttpStatus === 429) {
          return new Response('Too many requests', {
            status: 429,
            headers: { 'retry-after': '180' }
          })
        }
        return new Response(
          JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
              primary_window: { used_percent: 22, limit_window_seconds: 18000, reset_at: Math.floor((fakeNow + 3600_000) / 1000) }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },
      probeAgyUsage: async () => {
        agyCalls += 1
        return {
          ok: true,
          binaryPath: '/usr/local/bin/agy',
          stdout: '{}',
          stderr: '',
          exitCode: 0,
          command: 'usage',
          parsedJson: {
            status: 'SUCCESS',
            command: {
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Gemini Models',
                  window: '5h',
                  remaining_fraction: 0.8,
                  reset_time: new Date(fakeNow + 3600_000).toISOString()
                }
              ]
            }
          },
          checkedAt: fakeNow
        }
      },
      homeDir: dir,
      now: () => fakeNow
    })

    const updates: number[] = []
    const unsub = qm.subscribe(() => updates.push(fakeNow))

    // 1. HTTP 429 sets retryAtMs = fakeNow + 180s (> 30s streak-1 backoff)
    const after429 = await qm.refresh({ provider: 'codex', force: false })
    assert.equal(httpCalls, 1)
    assert.equal(after429.providers.codex.status, 'error')
    assert.equal(after429.providers.codex.failureKind, 'rate-limited')
    assert.equal(after429.providers.codex.retryAtMs, fakeNow + 180_000)

    // 2. Non-forced refresh during cooldown is suppressed
    fakeNow += 60_000
    await qm.refresh({ provider: 'codex', force: false })
    assert.equal(httpCalls, 1, 'cooldown must suppress non-forced refresh')

    // 3. Forced refresh bypasses cooldown and succeeds
    nextHttpStatus = 200
    const afterForce = await qm.refresh({ provider: 'codex', force: true })
    assert.equal(httpCalls, 2)
    assert.equal(afterForce.providers.codex.status, 'ok')
    assert.equal(afterForce.providers.codex.session?.usedPercent, 22)

    // 4. refreshOnWindowFocus throttles to 5 min
    await qm.refresh({ provider: 'antigravity', force: true })
    assert.equal(agyCalls, 1)
    fakeNow += 120_000 // only 2 min elapsed
    await qm.refreshOnWindowFocus()
    assert.equal(httpCalls, 2, 'focus refresh must be throttled under 5m')
    assert.equal(agyCalls, 1, 'focus refresh must be throttled under 5m')

    fakeNow += 240_000 // now 6 min elapsed
    await qm.refreshOnWindowFocus()
    assert.equal(httpCalls, 3)
    assert.equal(agyCalls, 2)

    // 5. Passive live-session notification updates Codex snapshot immediately
    const updatesBeforeLive = updates.length
    qm.ingestCodexRateLimitNotification({
      rateLimits: {
        primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: Math.floor((fakeNow + 1800_000) / 1000) }
      }
    })
    const afterLive = qm.getState()
    assert.equal(afterLive.providers.codex.source, 'live-session')
    assert.equal(afterLive.providers.codex.session?.usedPercent, 55)
    assert.equal(afterLive.providers.codex.planType, 'plus', 'preserves prior planType')
    assert.ok(updates.length > updatesBeforeLive)

    // 6. onSpaceChanged resets stale space snapshots
    qm.onSpaceChanged()
    const afterSpace = qm.getState()
    assert.equal(afterSpace.providers.codex.status, 'idle')
    assert.equal(afterSpace.providers.codex.session, null)
    assert.equal(afterSpace.providers.antigravity.status, 'idle')

    unsub()
    qm.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('QuotaManager onSpaceChanged clears stale inFlight probes without stalling and global force respects enabledAgents', async () => {
  const now = Date.UTC(2026, 11, 9, 10, 0, 0)
  let activeSpace: 'space-a' | 'space-b' = 'space-a'
  let resolveSpaceACodex: (() => void) | null = null
  let codexCalls = 0
  let agyCalls = 0

  const qm = new QuotaManager({
    getSettings: () => DEFAULT_APP_SETTINGS,
    isWindowActive: () => true,
    initialDelayMs: 60_000,
    readCodexRateLimits: async () => {
      codexCalls += 1
      const capturedSpace = activeSpace
      if (capturedSpace === 'space-a') {
        await new Promise<void>((resolve) => {
          resolveSpaceACodex = resolve
        })
        return {
          account: { account: { type: 'chatgpt', email: 'a@example.com', planType: 'plus' } },
          rateLimits: {
            rateLimits: {
              primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: Math.floor((now + 3600_000) / 1000) }
            }
          }
        }
      }
      return {
        account: { account: { type: 'chatgpt', email: 'b@example.com', planType: 'team' } },
        rateLimits: {
          rateLimits: {
            primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: Math.floor((now + 3600_000) / 1000) }
          }
        }
      }
    },
    probeAgyUsage: async (opts) => {
      agyCalls += 1
      const capturedSpace = activeSpace
      if (capturedSpace === 'space-a') {
        return new Promise((resolve) => {
          opts?.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                ok: false,
                binaryPath: '/usr/local/bin/agy',
                stdout: '',
                stderr: '',
                exitCode: null,
                command: 'usage',
                parsedJson: null,
                checkedAt: now,
                error: 'Aborted',
                failureKind: 'unknown'
              }),
            { once: true }
          )
        })
      }
      return {
        ok: true,
        binaryPath: '/usr/local/bin/agy',
        stdout: '{}',
        stderr: '',
        exitCode: 0,
        command: 'usage',
        parsedJson: {
          status: 'SUCCESS',
          command: {
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini Models',
                window: '5h',
                remaining_fraction: 0.77,
                reset_time: new Date(now + 3600_000).toISOString()
              }
            ]
          }
        },
        checkedAt: now
      }
    },
    now: () => now
  })

  try {
    qm.start()
    // Start a refresh in space-a that remains in-flight for both Codex and Antigravity
    const firstRefresh = qm.refresh({ force: true })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(codexCalls, 1)
    assert.equal(agyCalls, 1)

    // Switch to space-b WHILE space-a fetches are still in-flight!
    activeSpace = 'space-b'
    qm.onSpaceChanged()

    // Wait for space-b's refresh triggered by onSpaceChanged() to complete
    await new Promise((r) => setTimeout(r, 40))

    // Now let the obsolete space-a Codex promise resolve — it must NOT overwrite space-b!
    resolveSpaceACodex?.()
    await firstRefresh
    await new Promise((r) => setTimeout(r, 15))

    const state = qm.getState()
    assert.equal(codexCalls, 2, 'space-b must launch a fresh Codex fetch instead of reusing stale inFlight')
    assert.equal(agyCalls, 2, 'space-b must launch a fresh Agy fetch after aborting space-a')
    assert.equal(state.providers.codex.status, 'ok')
    assert.equal(state.providers.codex.accountLabel, 'b@example.com')
    assert.equal(state.providers.codex.session?.usedPercent, 14)
    assert.equal(state.providers.antigravity.status, 'ok')
    assert.equal(state.providers.antigravity.session?.usedPercent, 23)
  } finally {
    qm.dispose()
  }

  // Global force refresh (`refresh({ force: true })` without `provider`) must skip disabled providers
  let disabledCodexCalls = 0
  let enabledAgyCalls = 0
  const disabledSettings: AppSettings = {
    ...DEFAULT_APP_SETTINGS,
    enabledAgents: { codex: false, antigravity: true }
  }
  const qm2 = new QuotaManager({
    getSettings: () => disabledSettings,
    isWindowActive: () => true,
    readCodexRateLimits: async () => {
      disabledCodexCalls += 1
      return {
        account: { account: { type: 'chatgpt', email: 'explicit@example.com', planType: 'plus' } },
        rateLimits: {
          rateLimits: {
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor((now + 3600_000) / 1000) }
          }
        }
      }
    },
    probeAgyUsage: async () => {
      enabledAgyCalls += 1
      return {
        ok: true,
        binaryPath: '/usr/local/bin/agy',
        stdout: '{}',
        stderr: '',
        exitCode: 0,
        command: 'usage',
        parsedJson: {
          status: 'SUCCESS',
          command: {
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Gemini Models',
                window: '5h',
                remaining_fraction: 0.9,
                reset_time: new Date(now + 3600_000).toISOString()
              }
            ]
          }
        },
        checkedAt: now
      }
    },
    now: () => now
  })

  try {
    await qm2.refresh({ force: true })
    assert.equal(disabledCodexCalls, 0, 'global force refresh must NOT spawn disabled codex provider')
    assert.equal(enabledAgyCalls, 1)

    // Explicit per-provider forced refresh still works when requested directly
    await qm2.refresh({ provider: 'codex', force: true })
    assert.equal(disabledCodexCalls, 1)
    assert.equal(qm2.getState().providers.codex.status, 'ok')
  } finally {
    qm2.dispose()
  }
})

test('ProviderManager.probeAgyUsage deduplicates concurrent spawns, passes root isolation flags, and falls back to -p /usage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-usage-probe-'))
  const countFile = path.join(dir, 'invocations.log')
  const fakeAgy = path.join(dir, 'fake-agy')

  try {
    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(process.env.AGY_LOG, JSON.stringify({ args, noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }) + "\\n");',
        'let idx = 0;',
        'while (idx < args.length && (args[idx] === "--gemini_dir" || args[idx] === "--app_data_dir")) { idx += 2; }',
        'const rest = args.slice(idx);',
        'if (rest[0] === "usage") {',
        '  process.stderr.write("unknown command usage\\n");',
        '  process.exit(1);',
        '}',
        'if (rest[0] === "-p" && rest[1] === "/usage") {',
        '  setTimeout(() => {',
        '    process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { buckets: [{ id: "g-5h", name: "Gemini", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-09T12:00:00Z" }] } }));',
        '    process.exit(0);',
        '  }, 30);',
        '  return;',
        '}',
        'process.exit(1);'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    const settings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { antigravity: fakeAgy },
      agentExtraEnv: { AGY_LOG: countFile }
    }
    const pm = new ProviderManager({
      getSettings: () => settings,
      homeDir: dir
    })

    const isolation = { agyGeminiDir: path.join(dir, 'gem'), agyAppDataDirName: 'tboat-test' }
    // Concurrent probes must deduplicate into ONE spawn chain!
    const [r1, r2] = await Promise.all([
      pm.probeAgyUsage({ isolation }),
      pm.probeAgyUsage({ isolation })
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r1.command, 'print-usage')

    // Subsequent non-forced call hits 60s cache with ZERO extra spawns
    const r3 = await pm.probeAgyUsage({ isolation })
    assert.equal(r3.ok, true)

    const logs = (await readFile(countFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { args: string[]; noUpdate: string })

    assert.equal(logs.length, 2, '1) isolated usage --json, 2) isolated -p /usage fallback (no duplicate spawns)')
    assert.ok(logs.every((l) => l.noUpdate === 'true'))
    assert.deepEqual(logs[0]?.args.slice(0, 6), [
      '--gemini_dir',
      path.resolve(isolation.agyGeminiDir),
      '--app_data_dir',
      isolation.agyAppDataDirName,
      'usage',
      '--json'
    ])
    assert.deepEqual(logs[1]?.args.slice(0, 6), [
      '--gemini_dir',
      path.resolve(isolation.agyGeminiDir),
      '--app_data_dir',
      isolation.agyAppDataDirName,
      '-p',
      '/usage'
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Browser tool titles render friendly Built-in Browser labels instead of Team Skill MCP', () => {
  // Codex MCP tool titles
  assert.equal(formatToolTitle('mcpToolCall', 'tboat_browser.browser_snapshot'), 'Built-in Browser · Snapshot')
  assert.equal(formatToolTitle('mcpToolCall', 'tboat_browser.browser_click'), 'Built-in Browser · Click')
  assert.equal(formatToolTitle('mcpToolCall', 'tboat_browser.browser_open_url'), 'Built-in Browser · Open URL')
  assert.equal(formatToolTitle('mcpToolCall', 'browser_screenshot'), 'Built-in Browser · Screenshot')
  assert.ok(
    formatToolTitle('mcpToolCall', 'tboat.search_memories').includes('Team Skill / MCP'),
    'enterprise tboat MCP calls keep Team Skill / MCP label'
  )

  // Antigravity ACP tool titles
  assert.equal(
    friendlyAgyToolTitle('tboat-browser:browser_snapshot', 'mcp'),
    'Built-in Browser · Snapshot'
  )
  assert.equal(
    friendlyAgyToolTitle('tboat-browser:browser_click', 'mcp', { ref: '@e12' }),
    'Built-in Browser · Click (@e12)'
  )
  assert.equal(
    friendlyAgyToolTitle('mcp__tboat-browser__browser_open_url', 'other', { url: 'http://localhost:5173' }),
    'Built-in Browser · Open URL (http://localhost:5173)'
  )

  // MCP tool error/output unwrapping avoids raw JSON wrappers and huge base64 blobs
  assert.equal(
    formatMcpToolOutput({ message: 'MCP tool call requires approval' }, true),
    'MCP tool call requires approval'
  )
  assert.equal(
    formatMcpToolOutput(
      {
        content: [
          { type: 'text', text: '{"ok":true}' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' }
        ]
      },
      false
    ),
    '{"ok":true}\n\n[image: image/png]'
  )
  assert.equal(
    friendlyAgyToolTitle('tboat-browser:browser_console', 'read'),
    'Built-in Browser · Console Logs'
  )
  assert.ok(
    friendlyAgyToolTitle('tboat:upsert_memory', 'mcp').includes('Team Skill'),
    'non-browser MCP calls keep Team Skill label'
  )
})

test('LazyTerminalManager injects TBOAT_BROWSER_URL, TBOAT_BROWSER_TOKEN, and prepends binDir to PATH', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-pty-browser-'))
  const binDir = path.join(dir, 'tboat-bin')
  await mkdir(binDir, { recursive: true })
  const outFile = path.join(dir, 'env-check.txt')
  let exitResolve: (() => void) | null = null
  const exited = new Promise<void>((r) => {
    exitResolve = r
  })

  const mgr = new LazyTerminalManager({
    getMcpEnv: () => null,
    onData: () => undefined,
    onExit: () => exitResolve?.()
  })
  mgr.setBrowserEnvProvider(() => ({
    baseUrl: 'http://127.0.0.1:49111',
    token: 'pty-browser-tok',
    binDir
  }))

  try {
    const created = await mgr.create({
      cwd: dir,
      command: `printf "%s\\n%s\\n%s\\n" "$TBOAT_BROWSER_URL" "$TBOAT_BROWSER_TOKEN" "$PATH" > ${JSON.stringify(outFile)}`
    })
    assert.equal(created.ok, true)
    await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))])
    const lines = (await readFile(outFile, 'utf8')).trim().split('\n')
    assert.equal(lines[0], 'http://127.0.0.1:49111')
    assert.equal(lines[1], 'pty-browser-tok')
    assert.ok(lines[2]?.includes(binDir), 'PATH must include browser CLI shim binDir')
  } finally {
    mgr.disposeAll()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LocalAgentEngine forwards browserMcp in Personal & Enterprise spaces and injects SessionStart guidance once', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-engine-browser-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()

    const capturedTurns: AgentSendTurnParams[] = []
    const mockAdapter: AgentAdapter = {
      kind: 'codex',
      async getModelCatalog(): Promise<AgentModelCatalog> {
        return { agentType: 'codex', models: [], defaultModelId: null, fetchedAt: new Date().toISOString() }
      },
      async getCapabilities(): Promise<AgentCapabilitiesSnapshot> {
        return {
          agentType: 'codex',
          commands: [],
          skills: [],
          plugins: [],
          apps: [],
          mcpServers: [],
          fetchedAt: new Date().toISOString()
        }
      },
      async sendTurn(params: AgentSendTurnParams): Promise<void> {
        capturedTurns.push(params)
        params.callbacks.onExternalThreadId('thr-browser-1')
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          turnId: 'turn-1',
          messageId: params.messageId,
          durationMs: 5
        })
      },
      async abortTurn(): Promise<void> {},
      async respondApproval() {
        return { ok: true }
      },
      async respondAskQuestion() {
        return { ok: true }
      },
      async closeSession(): Promise<void> {},
      async disposeAll(): Promise<void> {}
    }

    const browserCfg: BrowserMcpConfig = {
      mcpUrl: 'http://127.0.0.1:43123/mcp',
      baseUrl: 'http://127.0.0.1:43123',
      token: 'browser-secret-token',
      binDir: path.join(userData, 'bin')
    }

    const engine = new LocalAgentEngine({
      userDataPath: userData,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        primarySkillsDir: '',
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })
    engine.registerAdapter(mockAdapter)
    engine.setBrowserControlConfig(browserCfg)
    await engine.init()

    const personalSess = await engine.createSession({ title: 'Personal Browser Test', agentType: 'codex' })
    await engine.sendMessage(personalSess.id, { text: 'Open localhost:3000' })
    await new Promise((r) => setTimeout(r, 25))

    const expectedBrowserMcp: BrowserMcpConfig = {
      ...browserCfg,
      mcpUrl: `${browserCfg.mcpUrl}?session=${personalSess.id}`
    }
    assert.equal(capturedTurns.length, 1)
    assert.equal(capturedTurns[0]?.mcpEnv, null, 'Personal space still has no enterprise MCP')
    assert.deepEqual(capturedTurns[0]?.browserMcp, expectedBrowserMcp, 'Personal space MUST receive session-scoped browserMcp')
    assert.ok(capturedTurns[0]?.systemContext?.includes('<tboat_browser_tools>'))
    assert.ok(capturedTurns[0]?.systemContext?.includes('browser_snapshot'))

    // Turn 2 (existing externalThreadId): prompt-cache safe — must NOT re-inject <tboat_browser_tools>
    await engine.sendMessage(personalSess.id, { text: 'Click submit' })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(capturedTurns.length, 2)
    assert.deepEqual(capturedTurns[1]?.browserMcp, expectedBrowserMcp)
    assert.equal(capturedTurns[1]?.systemContext?.includes('<tboat_browser_tools>') ?? false, false)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('CodexAppServerAdapter wires browser MCP + rateLimits RPC/notifications and AgyAcpAdapter wires tboat-browser MCP', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-adapter-browser-quota-'))
  const ws = path.join(dir, 'ws')
  const codexLog = path.join(dir, 'codex.jsonl')
  const agyLog = path.join(dir, 'agy.jsonl')
  const fakeCodex = path.join(dir, 'fake-codex')
  const fakeAgy = path.join(dir, 'fake-agy')

  const browserCfg: BrowserMcpConfig = {
    mcpUrl: 'http://127.0.0.1:45555/mcp',
    baseUrl: 'http://127.0.0.1:45555',
    token: 'tok-browser-xyz'
  }

  try {
    await mkdir(ws, { recursive: true })
    await writeFile(
      fakeCodex,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        'const logFile = process.env.CODEX_LOG;',
        'fs.appendFileSync(logFile, JSON.stringify({ argv: process.argv.slice(2), browserUrl: process.env.TBOAT_BROWSER_URL, browserToken: process.env.TBOAT_BROWSER_TOKEN }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  if (msg.method === "account/read") return send({ jsonrpc: "2.0", id: msg.id, result: { account: { type: "chatgpt", email: "c@example.com", planType: "plus" } } });',
        '  if (msg.method === "account/rateLimits/read") return send({ jsonrpc: "2.0", id: msg.id, result: { rateLimits: { primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796820000 } } } });',
        '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });',
        '  if (msg.method === "turn/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-1" } } });',
        '    setImmediate(() => {',
        '      send({ jsonrpc: "2.0", method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796820000 } } } });',
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "t-1", status: "completed" } } });',
        '    });',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        'const logFile = process.env.AGY_LOG;',
        'fs.appendFileSync(logFile, JSON.stringify({ browserUrl: process.env.TBOAT_BROWSER_URL, browserToken: process.env.TBOAT_BROWSER_TOKEN }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
        '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-b1" } });',
        '  if (msg.method === "session/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-b2" } });',
        '  if (msg.method === "session/prompt") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    const settings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: fakeCodex, antigravity: fakeAgy },
      agentExtraEnv: { CODEX_LOG: codexLog, AGY_LOG: agyLog }
    }

    const codexAdapter = new CodexAppServerAdapter(() => settings)
    const agyAdapter = new AgyAcpAdapter(() => settings)

    try {
      const liveNotifications: Array<Record<string, unknown>> = []
      codexAdapter.setRateLimitsListener((payload) => liveNotifications.push(payload))

      await codexAdapter.sendTurn({
        sessionId: 'codex-b1',
        messageId: 'm1',
        cwd: ws,
        externalThreadId: null,
        permissionMode: 'ask',
        modelId: null,
        reasoningEffort: null,
        serviceTier: 'default',
        text: 'check browser',
        mcpEnv: null,
        browserMcp: browserCfg,
        callbacks: { onEvent: () => undefined, onExternalThreadId: () => undefined }
      })

      assert.equal(liveNotifications.length, 1, 'account/rateLimits/updated must invoke registered listener')

      const rlRes = await codexAdapter.readRateLimits(ws)
      const parsedRpc = parseCodexRpcQuota(rlRes)
      assert.equal(parsedRpc.status, 'ok')
      assert.equal(parsedRpc.session?.usedPercent, 18)

      const codexEntries = (await readFile(codexLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const spawnEntry = codexEntries[0]!
      const argv = spawnEntry.argv as string[]
      assert.ok(argv.includes(`mcp_servers.tboat_browser.url=${JSON.stringify(browserCfg.mcpUrl)}`))
      assert.ok(argv.includes('mcp_servers.tboat_browser.bearer_token_env_var="TBOAT_BROWSER_TOKEN"'))
      assert.equal(
        argv.includes('mcp_servers.tboat_browser.default_tools_approval_mode="approve"'),
        false,
        'Codex must NOT pass blanket default_tools_approval_mode=approve on MCP servers'
      )
      assert.equal(spawnEntry.browserUrl, browserCfg.baseUrl)
      assert.equal(spawnEntry.browserToken, browserCfg.token)
      const threadStart = codexEntries.find((e) => e.method === 'thread/start')
      const threadConfig = (threadStart?.params as Record<string, unknown>)?.config as Record<string, string>
      assert.equal(threadConfig['shell_environment_policy.set.TBOAT_BROWSER_URL'], browserCfg.baseUrl)
      assert.equal(threadConfig['shell_environment_policy.set.TBOAT_BROWSER_TOKEN'], browserCfg.token)

      // Agy adapter: Personal space (`mcpEnv: null`) still gets `tboat-browser` in `session/new` & `session/fork`
      await agyAdapter.sendTurn({
        sessionId: 'agy-b1',
        messageId: 'm1',
        cwd: ws,
        externalThreadId: null,
        permissionMode: 'ask',
        modelId: null,
        reasoningEffort: null,
        serviceTier: 'default',
        text: 'open page',
        mcpEnv: null,
        browserMcp: browserCfg,
        callbacks: { onEvent: () => undefined, onExternalThreadId: () => undefined }
      })
      const forkedId = await agyAdapter.forkThread('agy-b1', ws, null, browserCfg)
      assert.equal(forkedId, 'acp-b2')

      const agyEntries = (await readFile(agyLog, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.equal(agyEntries[0]?.browserUrl, browserCfg.baseUrl)
      assert.equal(agyEntries[0]?.browserToken, browserCfg.token)
      const sessionNew = agyEntries.find((e) => e.method === 'session/new')
      const sessionFork = agyEntries.find((e) => e.method === 'session/fork')
      const newServers = (sessionNew?.params as Record<string, unknown>)?.mcpServers as Array<{ name: string; url: string }>
      const forkServers = (sessionFork?.params as Record<string, unknown>)?.mcpServers as Array<{ name: string; url: string }>
      assert.equal(newServers[0]?.name, 'tboat-browser')
      assert.equal(newServers[0]?.url, browserCfg.mcpUrl)
      assert.equal(forkServers[0]?.name, 'tboat-browser')
      assert.equal(forkServers[0]?.url, browserCfg.mcpUrl)
    } finally {
      await Promise.all([codexAdapter.disposeAll(), agyAdapter.disposeAll()])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
