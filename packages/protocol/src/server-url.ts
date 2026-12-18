export const COMPANY_CODE_REGEX = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export const RESERVED_COMPANY_CODES: ReadonlySet<string> = new Set([
  'www', 'api', 'app', 'admin', 'mcp', 'auth', 'login', 'logout', 'setup',
  'console', 'cloud', 'billing', 'pay', 'status', 'health', 'metrics',
  'docs', 'help', 'support', 'blog', 'mail', 'smtp', 'imap', 'ftp',
  'static', 'assets', 'cdn', 'files', 'media', 'ws', 'wss', 'sse',
  'tboat', 'system', 'root', 'internal', 'operator', 'public', 'private',
  'well-known', 'test', 'staging', 'dev', 'prod', 'demo', 'sandbox',
]);

export function isReservedCompanyCode(code: string): boolean {
  return RESERVED_COMPANY_CODES.has(code.trim().toLowerCase());
}

export function validateCompanyCode(
  raw: string,
): { valid: true; code: string } | { valid: false; reason: 'invalid_format' | 'reserved' } {
  const code = raw.trim().toLowerCase();
  if (!COMPANY_CODE_REGEX.test(code) || code.includes('--')) {
    return { valid: false, reason: 'invalid_format' };
  }
  if (RESERVED_COMPANY_CODES.has(code)) {
    return { valid: false, reason: 'reserved' };
  }
  return { valid: true, code };
}

export function isValidCompanyCode(code: string): boolean {
  return validateCompanyCode(code).valid;
}

export interface NormalizedServerUrl {
  /** Normalized base URL without trailing slash, e.g. https://tboat.acme.com or https://app.tboat.app/acme */
  baseUrl: string;
  /** Lowercase scheme + host[:port] */
  origin: string;
  /** Path prefix: "" when hosted at root, or "/acme" (no trailing slash) */
  basePath: string;
  /** Stable lowercase key for local disk space isolation, cache, and skill sync */
  storageKey: string;
}

const KNOWN_ENDPOINT_SUFFIX_PATTERNS: ReadonlyArray<RegExp> = [
  /\/admin(?:\/(?:index\.html|login|logout|setup|join|register|onboarding|dashboard|org|organization|members|teams|projects|assets|skills|memories|catalog|research|usage|audit|nodes|requirements|settings))?$/i,
  /\/mcp(?:\/(?:memory|skill|board))?$/i,
  /\/api(?:\/v1(?:\/.*)?)?$/i,
];

function isPrivateRfc1918Ipv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function shouldDefaultToHttp(rawHostWithPort: string): boolean {
  const trimmed = rawHostWithPort.trim().toLowerCase();
  if (!trimmed) return false;
  let host = trimmed;
  let port: string | null = null;
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx >= 0) {
      const rest = host.slice(closeIdx + 1);
      if (rest.startsWith(':')) port = rest.slice(1);
      host = host.slice(1, closeIdx);
    }
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx >= 0) {
      port = host.slice(colonIdx + 1);
      host = host.slice(0, colonIdx);
    }
  }
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local')
  ) {
    return true;
  }
  // Treat RFC1918 private LAN IPv4 literals with an explicit non-443 port as http://
  if (port && port !== '443' && isPrivateRfc1918Ipv4(host)) {
    return true;
  }
  return false;
}

export function normalizeServerBaseUrl(raw: string): NormalizedServerUrl {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Server URL must not be empty');
  }

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    const hostPart = candidate.split(/[/?#]/, 1)[0] ?? '';
    const scheme = shouldDefaultToHttp(hostPart) ? 'http://' : 'https://';
    candidate = `${scheme}${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid server URL: ${raw}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported server URL protocol: ${parsed.protocol}`);
  }

  // Strip query, hash, collapse duplicate slashes, trim trailing slash
  let pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');

  // Iteratively strip mistakenly pasted endpoint suffixes (/admin, /mcp, /api/v1)
  let prev: string;
  do {
    prev = pathname;
    for (const pattern of KNOWN_ENDPOINT_SUFFIX_PATTERNS) {
      pathname = pathname.replace(pattern, '').replace(/\/+$/, '');
    }
  } while (pathname !== prev);

  const basePath = pathname === '/' ? '' : pathname;
  const origin = parsed.origin.toLowerCase();
  const baseUrl = `${origin}${basePath}`;

  return {
    baseUrl,
    origin,
    basePath,
    storageKey: baseUrl.toLowerCase(),
  };
}

export function buildServerEndpoint(baseUrl: string, subPath: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const cleanSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `${cleanBase}${cleanSubPath}`;
}

function isSafeSameHostServerUrl(base: URL, candidate: URL): boolean {
  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
    return false;
  }
  if (candidate.username || candidate.password) {
    return false;
  }
  const sameHost = base.hostname.toLowerCase() === candidate.hostname.toLowerCase();
  if (!sameHost) {
    return false;
  }
  // Never allow silent HTTPS -> HTTP downgrade; only same protocol or HTTP -> HTTPS upgrade.
  const sameProtocol = base.protocol === candidate.protocol;
  const isHttpToHttpsUpgrade =
    base.protocol === 'http:' && candidate.protocol === 'https:';
  if (!sameProtocol && !isHttpToHttpsUpgrade) {
    return false;
  }
  const samePort = base.port === candidate.port;
  const defaultPortUpgrade =
    isHttpToHttpsUpgrade && base.port === '' && candidate.port === '';
  return samePort || defaultPortUpgrade;
}

/**
 * Safely adopts a server-reported canonical URL only when it stays on the same
 * hostname and port (or performs a default-port HTTP -> HTTPS upgrade).
 * Never downgrades an HTTPS URL to HTTP or redirects to another host.
 */
export function adoptCanonicalServerUrl(
  requestedBaseUrl: string,
  reportedCanonicalUrl: string | null | undefined,
): string {
  const requested = normalizeServerBaseUrl(requestedBaseUrl);
  if (!reportedCanonicalUrl?.trim()) return requested.baseUrl;
  try {
    const reported = normalizeServerBaseUrl(reportedCanonicalUrl);
    const reqParsed = new URL(requested.baseUrl);
    const repParsed = new URL(reported.baseUrl);
    if (isSafeSameHostServerUrl(reqParsed, repParsed)) {
      return reported.baseUrl;
    }
  } catch {
    // Keep requested URL when reported canonicalUrl is invalid or points elsewhere (e.g. tunnel/dev port)
  }
  return requested.baseUrl;
}

/**
 * Safely resolves a server-reported endpoint URL (e.g. MCP or Admin console URL)
 * against the connected base URL. Rejects mismatched hosts, mismatched ports,
 * non-HTTP(S) schemes, and HTTPS -> HTTP downgrades, falling back to
 * `buildServerEndpoint(connectedBaseUrl, fallbackSubPath)`.
 */
export function resolveSafeServerEndpoint(
  connectedBaseUrl: string,
  reportedEndpoint: string | null | undefined,
  fallbackSubPath: string,
): string {
  const normalizedBase = normalizeServerBaseUrl(connectedBaseUrl).baseUrl;
  const fallback = buildServerEndpoint(normalizedBase, fallbackSubPath);
  const candidate = reportedEndpoint?.trim();
  if (!candidate) return fallback;
  try {
    const connected = new URL(normalizedBase);
    const reported = new URL(candidate);
    if (isSafeSameHostServerUrl(connected, reported)) {
      return reported.href;
    }
  } catch {
    // Keep fallback when reported URL is malformed or points to a mismatched host (e.g. localhost behind proxy)
  }
  return fallback;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (v: string): [number, number, number] => {
    const core = v.trim().replace(/^v/i, '').split('-', 1)[0] ?? '0.0.0';
    const [maj = '0', min = '0', pat = '0'] = core.split('.');
    return [
      Number.parseInt(maj, 10) || 0,
      Number.parseInt(min, 10) || 0,
      Number.parseInt(pat, 10) || 0,
    ];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}
