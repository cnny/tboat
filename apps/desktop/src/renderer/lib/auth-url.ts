const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
const URL_MATCH_RE = /https?:\/\/[^\s"'<>)\]]+/gi
const URL_CONT_CHARS_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/
const URL_UNFINISHED_END_RE = /[=&?/%_~+-]$/
const PROSE_STATUS_LINE_RE = /^[A-Z][a-z]+(?:\.{2,}|[.!?:])$/
const DEVICE_CODE_LINE_RE = /^[A-Z0-9]{3,6}-[A-Z0-9]{3,6}$/
const NUMBERED_LIST_TOKEN_RE = /^\d+\.$/
const HYPHENATED_TITLE_WORD_RE = /^[A-Z][a-z]+-[a-z]+$/

const EXCLUDED_HOST_PREFIX_RE =
  /^(?:help|docs?|status|policies|policy|support|legal|trust|community|forum|blog)\./i

const EXCLUDED_PATH_SEGMENT_RE =
  /(?:^|\/)(?:terms(?:-of-(?:service|use))?|privacy(?:-policy)?|legal|cookies?|docs?|documentation|help|support|faq|status|changelog|pricing|policies|articles?|issues|releases|blog)(?:\/|$)/i

const AUTH_QUERY_PARAM_KEYS = new Set([
  'client_id',
  'state',
  'code_challenge',
  'code_challenge_method',
  'device_code',
  'user_code',
  'response_type',
  'redirect_uri',
  'samlrequest',
  'app_id',
  'corp_id'
])

const STRONG_AUTH_PATH_RE =
  /(?:^|\/)(?:device(?:auth|login)?|oauth2?|authorize|login|signin|sign-in|auth(?:en)?|sso|saml|oidc|activate|verify|realms|adfs|cas|passport)(?:\/|$)/i

const AUTH_HOST_LABEL_RE =
  /(?:^|\.)(?:auth|login|signin|sso|id|idp|identity|oauth|accounts|passport|okta|auth0|onelogin|keycloak|authing|duosecurity|pingidentity)\./i

const LOCAL_CALLBACK_PATH_RE = /(?:^|\/)(?:callback|cb|redirect|return)(?:\/|$)/i

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '')
}

/**
 * Rejoins long URLs that were soft-wrapped across terminal columns without gluing
 * ordinary trailing prose lines (e.g. `Then enter code:` or `Waiting...`) onto short URLs.
 */
export function unwrapSoftWrappedUrls(clean: string): string {
  const lines = clean.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const merged: string[] = []

  for (let i = 0; i < lines.length; i++) {
    let current = lines[i] ?? ''
    let lastSegmentLength = current.length
    while (i + 1 < lines.length && /https?:\/\/[^\s"'<>)\]]+$/.test(current)) {
      const nextRaw = lines[i + 1] ?? ''
      if (!nextRaw || /^\s/.test(nextRaw) || /^https?:\/\//i.test(nextRaw)) break

      const urlMatch = /https?:\/\/[^\s"'<>)\]]+$/.exec(current)
      const currentUrl = urlMatch?.[0] ?? ''
      const endsWithContinuationChar = URL_UNFINISHED_END_RE.test(currentUrl)

      if (!/\s/.test(nextRaw)) {
        if (
          !URL_CONT_CHARS_RE.test(nextRaw) ||
          PROSE_STATUS_LINE_RE.test(nextRaw) ||
          DEVICE_CODE_LINE_RE.test(nextRaw)
        ) {
          break
        }
        const nextHasUrlSyntax = /[=&?/%]/.test(nextRaw)
        const looksLikeWrappedLine =
          endsWithContinuationChar ||
          nextHasUrlSyntax ||
          lastSegmentLength >= 60
        if (!looksLikeWrappedLine) break
        current += nextRaw
        lastSegmentLength = nextRaw.length
        i += 1
        continue
      }

      const firstTokenMatch = /^([^\s"'<>)\]]+)([\s\S]*)$/.exec(nextRaw)
      if (!firstTokenMatch) break
      const firstToken = firstTokenMatch[1]
      const rest = firstTokenMatch[2]
      const isValidContinuationToken =
        URL_CONT_CHARS_RE.test(firstToken) &&
        !PROSE_STATUS_LINE_RE.test(firstToken) &&
        !NUMBERED_LIST_TOKEN_RE.test(firstToken) &&
        !HYPHENATED_TITLE_WORD_RE.test(firstToken) &&
        !DEVICE_CODE_LINE_RE.test(firstToken)
      if (
        isValidContinuationToken &&
        (endsWithContinuationChar || (lastSegmentLength >= 60 && /[=&%]/.test(firstToken)))
      ) {
        current += firstToken
        lines[i + 1] = rest.trimStart()
      }
      break
    }
    merged.push(current)
  }

  return merged.join('\n')
}

function scoreAuthUrlCandidate(rawUrl: string): number {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return -1
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return -1
  }

  const host = parsed.hostname.toLowerCase()
  const pathname = parsed.pathname.toLowerCase()

  if (EXCLUDED_HOST_PREFIX_RE.test(host) || EXCLUDED_PATH_SEGMENT_RE.test(pathname)) {
    return -1
  }

  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  if (isLoopback) {
    // Prefer external OAuth/SSO login URLs over local callback server URLs,
    // while still supporting local login UIs when no external auth URL is present.
    if (LOCAL_CALLBACK_PATH_RE.test(pathname)) {
      return 15
    }
    return 40
  }

  let score = 0

  let hasAuthQueryParam = false
  for (const key of parsed.searchParams.keys()) {
    if (AUTH_QUERY_PARAM_KEYS.has(key.toLowerCase())) {
      hasAuthQueryParam = true
      break
    }
  }
  if (hasAuthQueryParam) score += 100
  if (STRONG_AUTH_PATH_RE.test(pathname)) score += 50
  if (AUTH_HOST_LABEL_RE.test(host)) score += 20

  // Allow bespoke enterprise SSO URLs with non-root paths or query parameters as a low-priority
  // fallback (so we never drop self-hosted SSO behind a hardcoded domain whitelist),
  // while still rejecting bare marketing homepages like `https://openai.com/`.
  if (score === 0 && ((pathname && pathname !== '/') || parsed.search.length > 1)) {
    score = 1
  }

  return score
}

/**
 * Extracts the best authentication / SSO login URL from raw PTY output.
 * - Strips ANSI escapes and rejoins soft-wrapped terminal URLs
 * - Accepts any enterprise SSO / Okta / Keycloak / Feishu / OAuth endpoint (no narrow host whitelist)
 * - Excludes documentation, help, terms, privacy, and status pages
 * - Ranks URLs with explicit OAuth/auth signals ahead of generic links or local callback URLs
 */
export function extractAuthUrl(chunk: string): string | null {
  const clean = unwrapSoftWrappedUrls(stripAnsi(chunk))
  const matches = clean.match(URL_MATCH_RE)
  if (!matches || matches.length === 0) return null

  let bestUrl: string | null = null
  let bestScore = 0

  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?'"`>]+$/, '')
    const score = scoreAuthUrlCandidate(cleaned)
    if (score > 0 && score >= bestScore) {
      bestScore = score
      bestUrl = cleaned
    }
  }

  return bestUrl
}
