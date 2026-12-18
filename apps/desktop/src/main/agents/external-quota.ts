import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type { ExternalAgent } from '../../shared/agents.js'
import type { ProviderQuotaSnapshot, QuotaBucket, QuotaFailureKind } from '../../shared/types.js'
import { JsonRpcStdioClient } from './jsonrpc-stdio.js'
import {
  asFiniteNumber, asString, clampPercent, createIdleQuotaSnapshot,
  decodeJwtPayload, isJwtExpired, isRecord, normalizeEpochMs
} from './quota.js'

const execFileAsync = promisify(execFile)
const TIMEOUT = 15_000

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function percentage(used: unknown, limit: unknown, remaining?: unknown): number | null {
  const total = asFiniteNumber(limit)
  if (total === null || total <= 0) return null
  const spent = asFiniteNumber(used)
  const left = asFiniteNumber(remaining)
  if (spent !== null && spent >= 0) return spent / total * 100
  return left !== null && left >= 0 ? (1 - left / total) * 100 : null
}

function unavailable(provider: ExternalAgent, failureKind: QuotaFailureKind): ProviderQuotaSnapshot {
  return {
    ...createIdleQuotaSnapshot(provider), lastCheckedAt: Date.now(), failureKind,
    status: ['rate-limited', 'network', 'server'].includes(failureKind) ? 'error' : 'unavailable'
  }
}

// Only account-level meters reach the UI. Context occupancy and per-turn costs
// are reported by several of these protocols in separate, similarly named fields.
export function parseExternalQuota(
  provider: ExternalAgent, payload: unknown, source: ProviderQuotaSnapshot['source']
): ProviderQuotaSnapshot {
  if (!isRecord(payload)) return unavailable(provider, 'usage-unavailable')
  const snapshot = createIdleQuotaSnapshot(provider)
  const buckets: QuotaBucket[] = []
  const now = Date.now()
  function meter(id: string, name: string, percent: unknown, reset?: unknown, group?: string | null) {
    const used = asFiniteNumber(percent)
    const resetsAt = normalizeEpochMs(reset)
    if (used === null || used < 0 || (resetsAt && resetsAt <= now)) return
    buckets.push({ id, name, group, usedPercent: clampPercent(used), resetsAt })
  }
  function window(minutes: 300 | 10080, percent: unknown, reset: unknown) {
    const used = asFiniteNumber(percent)
    const resetsAt = normalizeEpochMs(reset)
    if (used === null || used < 0 || (resetsAt && resetsAt <= now)) return
    snapshot[minutes === 300 ? 'session' : 'weekly'] = { windowMinutes: minutes, usedPercent: clampPercent(used), resetsAt }
  }

  if (Array.isArray(payload.pools)) {
    // ACP quota/status and quota/status_update are full snapshots.
    for (const pool of records(payload.pools)) {
      const poolId = asString(pool.poolId)
      if (!poolId || pool.state === 'unavailable') continue
      for (const item of records(pool.meters)) {
        const id = asString(item.meterId)
        if (!id) continue
        const used = asFiniteNumber(item.usedPercent) ?? percentage(item.used, item.limit, item.remaining)
        const remaining = asFiniteNumber(item.remaining)
        if (used === null && remaining !== null && !snapshot.extraUsage) {
          const currencyCode = asString(item.unit)
          const currency = currencyCode && /^[A-Z]{3}$/.test(currencyCode)
          snapshot.extraUsage = {
            enabled: true, balance: remaining, unit: currency ? 'currency' : 'credits',
            currencyCode: currency ? currencyCode : null, resetsAt: normalizeEpochMs(item.resetsAt)
          }
        }
        if (poolId === 'plan' && (item.window === 'PT5H' || item.window === 'P7D')) {
          window(item.window === 'PT5H' ? 300 : 10080, used, item.resetsAt)
        } else {
          meter(`${poolId}/${id}`, asString(item.label) ?? id, used, item.resetsAt, asString(pool.label) ?? poolId)
        }
      }
    }
  } else if (provider === 'hermes') {
    snapshot.planType = asString(payload.plan) ?? asString(payload.provider)
    for (const [i, entry] of records(payload.windows).entries()) {
      meter(String(i), asString(entry.label) ?? String(i + 1), entry.used_percent, entry.resets_at)
    }
  } else if (provider === 'copilot' && isRecord(payload.quotaSnapshots)) {
    for (const [id, item] of Object.entries(payload.quotaSnapshots)) {
      if (!isRecord(item) || item.isUnlimitedEntitlement !== false) continue
      const remaining = asFiniteNumber(item.remainingPercentage)
      if (remaining !== null && remaining >= 0) meter(id, id.replaceAll('_', ' '), 100 - remaining, item.resetDate)
    }
  } else if (provider === 'kiro' && payload.success !== false) {
    const data = isRecord(payload.data) ? payload.data : payload
    snapshot.planType = asString(data.planName)
    for (const entry of records(data.usageBreakdowns)) {
      const id = asString(entry.resourceType)
      if (id && entry.hasLimit === true) {
        meter(id, asString(entry.displayName) ?? id, percentage(entry.used, entry.limit), data.billingCycleReset)
      }
    }
  } else if (provider === 'opencode') {
    if (isRecord(payload.go)) {
      const { rolling, weekly, monthly } = payload.go
      if (isRecord(rolling)) window(300, rolling.percent, rolling.resetsAt)
      if (isRecord(weekly)) window(10080, weekly.percent, weekly.resetsAt)
      if (isRecord(monthly)) meter('monthly', 'Go · 1mo', monthly.percent, monthly.resetsAt)
    }
    for (const [i, budget] of records(payload.budgets).entries()) {
      const names = records(budget.models).map(m => asString(m.name)).filter(Boolean)
      meter(String(i), names.join(', ') || 'USD · 1mo', percentage(budget.spent, budget.limit), budget.resetsAt)
    }
  } else if (provider === 'qoder' && isRecord(payload.usage)) {
    const usage = payload.usage
    snapshot.planType = asString(usage.userType)
    meter('total', 'Qoder', usage.totalUsagePercentage)
    for (const [key, name] of [['userQuota', 'Plan'], ['addOnQuota', 'Add-on'], ['orgResourcePackage', 'Organization']] as const) {
      const item = usage[key]
      if (isRecord(item) && item.available !== false) {
        meter(key, name, percentage(item.used, item.total ?? item.cap, item.remaining), null, asString(item.unit))
      }
    }
  } else if (provider === 'kimi') {
    const wallet = payload.boosterWallet
    if (isRecord(wallet) && isRecord(wallet.balance) && wallet.balance.type === 'BOOSTER') {
      const left = asFiniteNumber(wallet.balance.amountLeft)
      const limit = isRecord(wallet.monthlyChargeLimit) ? wallet.monthlyChargeLimit : null
      const spent = isRecord(wallet.monthlyUsed) ? wallet.monthlyUsed : null
      const used = asFiniteNumber(spent?.priceInCents)
      const cap = wallet.monthlyChargeLimitEnabled ? asFiniteNumber(limit?.priceInCents) : null
      if (left !== null || (used !== null && cap !== null && cap > 0)) {
        // Kimi's balance is denominated in millionths of a cent.
        snapshot.extraUsage = {
          enabled: true, unit: 'currency', currencyCode: asString(limit?.currency) ?? asString(spent?.currency) ?? 'USD',
          balance: left !== null ? left / 100_000_000 : null,
          spent: used !== null ? used / 100 : null, spendLimit: cap !== null ? cap / 100 : null,
          spentPercent: percentage(used, cap)
        }
      }
    }
    if (isRecord(payload.usages)) {
      for (const [key, name] of [['limit_5h', '5h'], ['limit_7d', '7d'], ['limit_month_total', '1mo'], ['limit_month_code', 'Code · 1mo']] as const) {
        const entry = payload.usages[key]
        if (!isRecord(entry)) continue
        const ratio = asFiniteNumber(entry.used_ratio)
        if (ratio === null) continue
        if (key === 'limit_5h') window(300, ratio * 100, entry.reset_time)
        else if (key === 'limit_7d') window(10080, ratio * 100, entry.reset_time)
        else meter(key, name, ratio * 100, entry.reset_time)
      }
    } else {
      // The original Kimi CLI reports absolute counts instead of used_ratio.
      const week = payload.usage
      if (isRecord(week)) window(10080, percentage(week.used, week.limit, week.remaining), week.resetTime)
      for (const [i, item] of records(payload.limits).entries()) {
        const detail = isRecord(item.detail) ? item.detail : item
        const used = percentage(detail.used, detail.limit, detail.remaining)
        const period = isRecord(item.window) ? item.window : item
        if (period.timeUnit === 'TIME_UNIT_MINUTE' && asFiniteNumber(period.duration) === 300) {
          window(300, used, detail.resetTime)
        } else {
          meter(String(i), asString(item.name) ?? asString(detail.name) ?? 'Kimi', used, detail.resetTime)
        }
      }
    }
  } else if (provider === 'cursor' && isRecord(payload.individualUsage)) {
    snapshot.planType = asString(payload.membershipType)
    const { plan, overall, onDemand } = payload.individualUsage
    if (isRecord(plan) && plan.enabled !== false && payload.isUnlimited !== true) {
      meter('plan', 'Plan', asFiniteNumber(plan.totalPercentUsed) ?? percentage(plan.used, plan.limit), payload.billingCycleEnd)
      meter('auto', 'Auto', plan.autoPercentUsed, payload.billingCycleEnd)
      meter('api', 'API', plan.apiPercentUsed, payload.billingCycleEnd)
    }
    for (const [id, item] of [['Overall', overall], ['On-Demand', onDemand]] as const) {
      if (isRecord(item) && item.enabled !== false) meter(id, id, percentage(item.used, item.limit), payload.billingCycleEnd)
    }
  }

  if (!snapshot.session && !snapshot.weekly && !buckets.length && !snapshot.extraUsage) {
    // A successful read can legitimately have no allowance, e.g. a free account.
    return { ...snapshot, status: 'unavailable', source, lastCheckedAt: now }
  }
  return { ...snapshot, status: 'ok', source, buckets, updatedAt: now, lastCheckedAt: now }
}

export async function readCopilot(command: string, env: NodeJS.ProcessEnv, method: 'account.getQuota' | 'auth.getStatus'): Promise<unknown> {
  const client = new JsonRpcStdioClient({
    command, env, cwd: os.tmpdir(), args: ['--headless', '--no-auto-update', '--stdio'],
    framing: 'content-length', onNotification: () => {}
  })
  try {
    await client.request('connect', {}, TIMEOUT)
    return await client.request(method, {}, TIMEOUT)
  } finally {
    await client.dispose()
  }
}

// Qoder SDK control requests. qodercli selects the existing signed-in user.
// No credential is copied, and no prompt or persistent session is submitted.
async function readQoder(command: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-qoder-'))
  try {
    const auth = path.join(dir, 'payload.json')
    await writeFile(auth, JSON.stringify({ type: 'qodercli' }), { mode: 0o600 })
    const child = spawn(command, [
      '--sdk', '--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--no-session-persistence'
    ], { cwd: dir, env: { ...env, QODER_SDK_AUTH_PAYLOAD_FILE: auth }, stdio: ['pipe', 'pipe', 'ignore'] })
    const lines = createInterface({ input: child.stdout })
    child.once('error', () => lines.close())
    child.stdin.on('error', () => lines.close())
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT)
    const request = (type: string) => child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: type, request: { type, subtype: type }
    }) + '\n')
    try {
      request('initialize')
      for await (const line of lines) {
        if (!line.startsWith('{')) continue
        const message = JSON.parse(line)
        if (message.type !== 'control_response') continue
        const result = message.response
        if (result?.subtype !== 'success') return null
        if (result.request_id === 'initialize') request('get_usage_info')
        if (result.request_id === 'get_usage_info') return result.response
      }
      return null
    } finally {
      clearTimeout(timer)
      lines.close()
      child.stdin.end()
      child.kill()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function readLogin(file: string, key: string): Promise<string | null> {
  try {
    const account = JSON.parse(await readFile(file, 'utf8'))
    return asString(account?.[key])
  } catch {
    return null
  }
}

async function readUsageApi(provider: 'kimi' | 'cursor', command: string, env: NodeJS.ProcessEnv): Promise<ProviderQuotaSnapshot> {
  const home = env.HOME || os.homedir()
  let url: string
  let headers: Record<string, string>
  if (provider === 'kimi') {
    // Let Kimi resolve the managed account, region and token rotation. An OAuth
    // key like oauth/kimi-code names a file in credentials/, not an OAuth path.
    const { stdout } = await execFileAsync(command, ['provider', 'list', '--json'], { env, cwd: os.tmpdir(), timeout: TIMEOUT })
    const managed = JSON.parse(stdout)?.providers?.['managed:kimi-code']
    const base = asString(env.KIMI_CODE_BASE_URL || managed?.baseUrl)?.replace(/\/+$/, '')
    if (!base || !['https://api.kimi.com/coding/v1', 'https://api.kimi.ai/coding/v1'].includes(base)) {
      return unavailable(provider, 'usage-unavailable')
    }
    const root = path.resolve(home, env.KIMI_CODE_HOME || '.kimi-code')
    const key = asString(managed?.oauth?.key)
    const token = managed?.oauth?.storage === 'file' && key && /^oauth\/kimi-code(?:-env-[a-f0-9]{16})?$/.test(key)
      ? await readLogin(path.join(root, 'credentials', path.basename(key) + '.json'), 'access_token')
      : asString(managed?.apiKey)
    if (!token) return unavailable(provider, 'missing-credentials')
    url = base + '/usages'
    headers = { Authorization: 'Bearer ' + token }
  } else {
    // cursor-agent login's own file. Never open a browser profile or prompt for a Keychain password.
    const root = process.platform === 'darwin' ? path.join(home, '.cursor')
      : process.platform === 'win32' ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Cursor')
      : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cursor')
    const token = await readLogin(path.join(root, 'auth.json'), 'accessToken')
    if (!token) return unavailable(provider, 'missing-credentials')
    const subject = asString(decodeJwtPayload(token)?.sub)?.split('|').pop()
    if (!subject || !/^[\w-]+$/.test(subject) || isJwtExpired(token)) return unavailable(provider, 'stale-token')
    url = 'https://cursor.com/api/usage-summary'
    headers = { Cookie: 'WorkosCursorSessionToken=' + subject + '%3A%3A' + token }
  }
  const response = await fetch(url, {
    headers: { ...headers, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT), redirect: 'error'
  })
  if (!response.ok) {
    return unavailable(provider, response.status === 429 ? 'rate-limited'
      : response.status === 401 || response.status === 403 ? 'stale-token' : 'server')
  }
  return parseExternalQuota(provider, await response.json(), 'oauth')
}

export async function readExternalQuota(
  provider: ExternalAgent, command: string | null, extraEnv: Record<string, string>,
  readAcp: () => Promise<unknown>
): Promise<ProviderQuotaSnapshot> {
  if (!command) return unavailable(provider, 'cli-unavailable')
  const env = buildAugmentedEnv(extraEnv)
  try {
    if (provider === 'kimi' || provider === 'cursor') return await readUsageApi(provider, command, env)
    if (provider === 'copilot') return parseExternalQuota(provider, await readCopilot(command, env, 'account.getQuota'), 'rpc')
    if (provider === 'qoder') return parseExternalQuota(provider, await readQoder(command, env), 'cli')
    if (provider === 'hermes' || provider === 'opencode') {
      const args = provider === 'hermes' ? ['usage', '--json'] : ['api', 'GET', '/api/experimental/usage/limits', '--standalone']
      const { stdout } = await execFileAsync(command, args, { env, cwd: os.tmpdir(), timeout: TIMEOUT })
      return parseExternalQuota(provider, JSON.parse(stdout), 'cli')
    }
    return parseExternalQuota(provider, await readAcp(), 'rpc')
  } catch {
    // CLI stderr and SDK error details can contain private account information.
    return unavailable(provider, 'usage-unavailable')
  }
}
