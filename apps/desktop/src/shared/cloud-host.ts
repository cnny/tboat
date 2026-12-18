import {
  isValidCompanyCode,
  normalizeServerBaseUrl,
  validateCompanyCode
} from '@tboat/protocol'

export const DEFAULT_CLOUD_BASE_DOMAIN = 'tboat.work'
export const DEFAULT_CLOUD_PROTOCOL = 'https' as const

export type CloudHostingProtocol = 'http' | 'https'

export type TboatCloudHostingConfig =
  | {
      enabled: true
      baseDomain: string
      consoleUrl: string
      protocol: CloudHostingProtocol
    }
  | {
      enabled: false
      baseDomain: null
      consoleUrl: null
      protocol?: undefined
    }

export interface TboatDeepLinkConnectPayload {
  serverUrl: string
  email: string | null
}

const DISABLED_DOMAIN_VALUES = new Set(['', 'none', 'disabled', 'false', 'off'])
const DNS_MULTI_LABEL_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
const IPV4_LITERAL_RE = /^\d+(?:\.\d+)+$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const BASIC_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

function normalizeBaseDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || /[\s/?#@\\]/.test(trimmed)) {
    return null
  }
  try {
    const parsed = new URL(`https://${trimmed}`)
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null
    }
    const hostname = parsed.hostname.toLowerCase()
    if (!hostname) return null
    if (hostname !== 'localhost') {
      if (IPV4_LITERAL_RE.test(hostname) || !DNS_MULTI_LABEL_HOST_RE.test(hostname)) {
        return null
      }
    }
    return parsed.port ? `${hostname}:${parsed.port}` : hostname
  } catch {
    return null
  }
}

function normalizeProtocol(raw: string | undefined): CloudHostingProtocol {
  const cleaned = raw?.trim().toLowerCase().replace(/:$/, '')
  return cleaned === 'http' ? 'http' : DEFAULT_CLOUD_PROTOCOL
}

function sanitizeHttpUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || !/^https?:\/\//i.test(trimmed)) {
    return null
  }
  const afterScheme = trimmed.replace(/^https?:\/\//i, '')
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? ''
  if (!authority || authority.includes('@') || authority.includes('\\')) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !parsed.hostname
    ) {
      return null
    }
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/**
 * Resolves optional hosted cloud onboarding defaults from environment variables.
 * White-label OSS builds can point `TBOAT_CLOUD_BASE_DOMAIN` at their own domain
 * or disable the hosted entry completely via `TBOAT_CLOUD_BASE_DOMAIN=""` / `"none"` / `"disabled"`.
 */
export function resolveCloudHostingConfig(
  env?: Record<string, string | undefined>
): TboatCloudHostingConfig {
  const sourceEnv = env ?? (typeof process !== 'undefined' ? process.env : {})
  const rawDomain = sourceEnv.TBOAT_CLOUD_BASE_DOMAIN

  if (rawDomain !== undefined && DISABLED_DOMAIN_VALUES.has(rawDomain.trim().toLowerCase())) {
    return { enabled: false, baseDomain: null, consoleUrl: null }
  }

  const candidateDomain = rawDomain === undefined ? DEFAULT_CLOUD_BASE_DOMAIN : rawDomain
  const baseDomain = normalizeBaseDomain(candidateDomain)
  if (!baseDomain) {
    return { enabled: false, baseDomain: null, consoleUrl: null }
  }

  const protocol = normalizeProtocol(sourceEnv.TBOAT_CLOUD_PROTOCOL)
  const defaultConsoleUrl = `${protocol}://console.${baseDomain}`
  const consoleUrl = sanitizeHttpUrl(sourceEnv.TBOAT_CLOUD_CONSOLE_URL) ?? defaultConsoleUrl

  return {
    enabled: true,
    baseDomain,
    consoleUrl,
    protocol
  }
}

/**
 * Builds a hosted workspace URL from a validated company code and base domain.
 */
export function buildCloudWorkspaceUrl(
  companyCode: string,
  baseDomain: string = DEFAULT_CLOUD_BASE_DOMAIN,
  protocol: CloudHostingProtocol = DEFAULT_CLOUD_PROTOCOL
): string {
  const validation = validateCompanyCode(companyCode)
  if (!validation.valid) {
    throw new Error(
      validation.reason === 'reserved'
        ? `Reserved company code: ${companyCode}`
        : `Invalid company code: ${companyCode}`
    )
  }
  const cleanDomain = normalizeBaseDomain(baseDomain)
  if (!cleanDomain) {
    throw new Error(`Invalid cloud base domain: ${baseDomain}`)
  }
  if (protocol !== 'http' && protocol !== 'https') {
    throw new Error(`Unsupported cloud protocol: ${String(protocol)}`)
  }
  return `${protocol}://${validation.code}.${cleanDomain}`
}

/**
 * Extracts a single-label valid company code when `serverUrl` points directly to
 * `https://{companyCode}.{baseDomain}` (with no custom subpath).
 */
export function extractCloudCompanyCode(
  serverUrl: string | null | undefined,
  baseDomain: string = DEFAULT_CLOUD_BASE_DOMAIN
): string | null {
  if (!serverUrl?.trim() || !baseDomain?.trim()) return null
  const cleanDomain = normalizeBaseDomain(baseDomain)
  if (!cleanDomain) return null

  let domainHost: string
  let domainPort: string
  try {
    const parsedDomain = new URL(`https://${cleanDomain}`)
    domainHost = parsedDomain.hostname.toLowerCase()
    domainPort = parsedDomain.port
  } catch {
    return null
  }

  let normalized: ReturnType<typeof normalizeServerBaseUrl>
  try {
    normalized = normalizeServerBaseUrl(serverUrl)
  } catch {
    return null
  }

  if (normalized.basePath !== '') return null

  let parsedServer: URL
  try {
    parsedServer = new URL(normalized.baseUrl)
  } catch {
    return null
  }

  if (parsedServer.port !== domainPort) return null

  const hostname = parsedServer.hostname.toLowerCase()
  const suffix = `.${domainHost}`
  if (!hostname.endsWith(suffix)) return null

  const sub = hostname.slice(0, hostname.length - suffix.length)
  if (!sub || sub.includes('.')) return null
  if (!isValidCompanyCode(sub)) return null
  return sub
}

/**
 * Builds an external console URL with query parameters safely appended.
 */
export function buildCloudConsoleUrl(
  consoleUrl: string,
  params: Record<string, string> = {}
): string | null {
  const safeBase = sanitizeHttpUrl(consoleUrl)
  if (!safeBase) return null
  const parsed = new URL(safeBase)
  for (const [key, value] of Object.entries(params)) {
    parsed.searchParams.set(key, value)
  }
  return parsed.href
}

/**
 * Parses and strictly validates `tboat://connect?url=<serverUrl>&email=<optionalEmail>`.
 * Only allows explicit `http:` / `https:` server URLs with no embedded credentials.
 */
export function parseTboatDeepLink(
  rawUrl: string | null | undefined
): TboatDeepLinkConnectPayload | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol.toLowerCase() !== 'tboat:') return null
  if (parsed.username || parsed.password || parsed.port) return null
  if (parsed.hostname.toLowerCase() !== 'connect') return null
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null

  const rawTarget = parsed.searchParams.get('url')?.trim() ?? ''
  if (!rawTarget || CONTROL_CHARS_RE.test(rawTarget) || /\s/.test(rawTarget)) {
    return null
  }
  if (!/^https?:\/\//i.test(rawTarget)) {
    return null
  }

  const afterScheme = rawTarget.replace(/^https?:\/\//i, '')
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? ''
  if (!authority || authority.includes('@') || authority.includes('\\')) {
    return null
  }

  let parsedTarget: URL
  try {
    parsedTarget = new URL(rawTarget)
  } catch {
    return null
  }

  if (
    (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') ||
    parsedTarget.username ||
    parsedTarget.password ||
    !parsedTarget.hostname
  ) {
    return null
  }

  let normalized: ReturnType<typeof normalizeServerBaseUrl>
  try {
    normalized = normalizeServerBaseUrl(rawTarget)
  } catch {
    return null
  }

  const rawEmail = parsed.searchParams.get('email')?.trim() ?? ''
  let email: string | null = null
  if (
    rawEmail &&
    rawEmail.length <= 254 &&
    !CONTROL_CHARS_RE.test(rawEmail) &&
    BASIC_EMAIL_RE.test(rawEmail)
  ) {
    email = rawEmail
  }

  return {
    serverUrl: normalized.baseUrl,
    email
  }
}

/**
 * Extracts the first valid `tboat://connect?...` deep link from process argv.
 */
export function extractTboatDeepLinkFromArgv(
  argv: readonly string[]
): TboatDeepLinkConnectPayload | null {
  for (const arg of argv) {
    if (typeof arg !== 'string') continue
    if (!/^tboat:/i.test(arg.trim())) continue
    const parsed = parseTboatDeepLink(arg)
    if (parsed) return parsed
  }
  return null
}
