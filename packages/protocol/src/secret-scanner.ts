import type { SecretFinding } from './skills.js';

const PLACEHOLDER_TOKEN_WORDS =
  '(?:example|sample|dummy|placeholder|changeme|change[_-]?me|replace[_-]?(?:me|with|this)|your|my|test|fake|mock|demo|redacted|masked|secret|token|key|api[_-]?key|password|passwd|pass|pwd|value|here|xxx+)';

/**
 * Strictly anchored placeholder value matcher so real secrets that merely contain
 * substrings like "example" or "your_" cannot bypass scanning.
 */
export const PLACEHOLDER_VALUE_RE = new RegExp(
  `^(?:` +
    `<[^>]+>|` +
    `\\$\\{[^}]+\\}|` +
    `\\{\\{[^}]+\\}\\}|` +
    `\\{[A-Za-z0-9_.-]+\\}|` +
    `\\$[A-Za-z_][A-Za-z0-9_]*|` +
    `process\\.env\\.[A-Za-z0-9_]+|` +
    `\\[REDACTED:[^\\]]+\\]|` +
    `\\*{4,}|` +
    `x{4,}|` +
    `(?:example|sample|dummy|placeholder|changeme|change[_-]?me|replace[_-]?(?:me|with|this)|your|redacted|masked)(?:[_-](?:${PLACEHOLDER_TOKEN_WORDS}|[a-z]+)){0,4}|` +
    `(?:fake|mock|demo|test)[_-](?:${PLACEHOLDER_TOKEN_WORDS})(?:[_-](?:${PLACEHOLDER_TOKEN_WORDS}|[a-z]+)){0,3}|` +
    `null|none|undefined|true|false|string|number|boolean|object|unknown|optional|required` +
  `)$`,
  'i',
);

/**
 * Anchored Chinese placeholder matcher: only exempts obvious placeholder phrases,
 * never arbitrary real secrets that happen to contain a CJK character.
 */
const ZH_PLACEHOLDER_VALUE_RE =
  /^(?:请(?:填写|替换|输入|配置|设置|填入|修改)(?:为)?[\u4e00-\u9fffA-Za-z0-9_-]{0,16}|(?:你的|您的|示例|测试|占位|默认|模拟|假)(?:的)?(?:占位符|密钥|秘钥|密码|口令|令牌|凭据|凭证|内容|值|token|key|secret|password|api[_-]?key)|占位符)$/i;

const MEMBER_EXPRESSION_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;

const PASCAL_OR_TYPE_IDENTIFIER_RE =
  /^[A-Z][a-z]+(?:[A-Z][A-Za-z]*)*$/;

const CAMEL_IDENTIFIER_NO_DIGITS_RE =
  /^[a-z]+(?:[A-Z][a-z]+)+$/;

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const FILESYSTEM_PATH_VALUE_RE =
  /^(?:\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+|\.\.?[\\/][A-Za-z0-9._/\\-]+|~[\\/][A-Za-z0-9._/\\-]+|[A-Za-z]:[\\/][A-Za-z0-9._/\\ -]+)$/;

const RELATIVE_SLASH_PATH_RE =
  /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]* )?PRIVATE KEY-----/g;

const SECRET_ASSIGNMENT_KEY_FRAGMENT =
  '[A-Za-z0-9_]*(?:password|passwd|db_pass|pwd|api_key|apikey|access_key|secret_key|client_secret|app_secret|webhook_secret|signing_secret|auth_token|access_token|refresh_token|private_key|_secret)';

const QUOTED_SECRET_ASSIGNMENT_RE = new RegExp(
  `((?:^|[\\s{,"'])(${SECRET_ASSIGNMENT_KEY_FRAGMENT})["']?\\s*[:=]\\s*)(["'])([^"'\\s]{8,})(\\3)`,
  'gi',
);

const UNQUOTED_SECRET_ASSIGNMENT_RE = new RegExp(
  `((?:^|[\\s{,])(${SECRET_ASSIGNMENT_KEY_FRAGMENT})\\s*[:=]\\s*)([^\\s'"\`#,;{}()[\\]]{8,})`,
  'gi',
);

export function isPlaceholderSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_VALUE_RE.test(trimmed) || ZH_PLACEHOLDER_VALUE_RE.test(trimmed);
}

function isBenignChineseProse(candidate: string): boolean {
  if (!CJK_CHAR_RE.test(candidate)) return false;
  if (ZH_PLACEHOLDER_VALUE_RE.test(candidate)) return true;
  const cjkCount = (candidate.match(/[\u4e00-\u9fff]/g) ?? []).length;
  // Reject prose exemptions if an ASCII secret-like token (6+ chars) is embedded
  const hasAsciiToken = /[A-Za-z0-9_+/=-]{6,}/.test(candidate);
  return cjkCount >= 2 && !hasAsciiToken;
}

export function isBenignUnquotedCodeOrProse(
  candidate: string,
  lineText: string,
  matchEnd: number,
): boolean {
  if (isBenignChineseProse(candidate)) return true;
  // Function call like password: validatePassword(input)
  if (lineText[matchEnd] === '(') return true;
  // Member/property expression like api_key: ctx.config.apiKey
  if (MEMBER_EXPRESSION_RE.test(candidate)) return true;
  // Pure PascalCase or camelCase TypeScript type/identifier with no digits or secret punctuation
  if (
    PASCAL_OR_TYPE_IDENTIFIER_RE.test(candidate) ||
    CAMEL_IDENTIFIER_NO_DIGITS_RE.test(candidate)
  ) {
    return true;
  }
  return false;
}

function isPwdFilesystemPath(key: string, candidate: string): boolean {
  const lowerKey = key.toLowerCase();
  if (!lowerKey.endsWith('pwd')) return false;
  if (FILESYSTEM_PATH_VALUE_RE.test(candidate)) return true;
  // Bare `pwd` commonly represents print-working-directory (e.g. `pwd: "apps/server"`)
  if (lowerKey === 'pwd' && RELATIVE_SLASH_PATH_RE.test(candidate)) {
    return true;
  }
  return false;
}

interface TokenSecretRule {
  kind: 'token';
  ruleId: string;
  label: string;
  redactionTag: string;
  pattern: RegExp;
}

interface BearerSecretRule {
  kind: 'bearer';
  ruleId: string;
  label: string;
  redactionTag: string;
  pattern: RegExp;
}

interface CredentialUrlRule {
  kind: 'credential_url';
  ruleId: string;
  label: string;
  redactionTag: string;
  pattern: RegExp;
}

interface AssignmentSecretRule {
  kind: 'quoted_assignment' | 'unquoted_assignment';
  ruleId: string;
  label: string;
  redactionTag: string;
  pattern: RegExp;
}

type UnifiedSecretRule =
  | TokenSecretRule
  | BearerSecretRule
  | CredentialUrlRule
  | AssignmentSecretRule;

const SPECIFIC_TOKEN_RULES: ReadonlyArray<TokenSecretRule> = [
  {
    kind: 'token',
    ruleId: 'anthropic_api_key',
    label: 'Anthropic API Key',
    redactionTag: 'ANTHROPIC_KEY',
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'openai_api_key',
    label: 'OpenAI API Key',
    redactionTag: 'OPENAI_KEY',
    pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'github_token',
    label: 'GitHub Personal / OAuth Access Token',
    redactionTag: 'GITHUB_TOKEN',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    kind: 'token',
    ruleId: 'gitlab_token',
    label: 'GitLab Personal Access Token',
    redactionTag: 'GITLAB_TOKEN',
    pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'aws_access_key',
    label: 'AWS Access Key ID',
    redactionTag: 'AWS_ACCESS_KEY',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'google_api_key',
    label: 'Google API Key',
    redactionTag: 'GOOGLE_API_KEY',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'slack_token',
    label: 'Slack Token',
    redactionTag: 'SLACK_TOKEN',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'stripe_live_key',
    label: 'Stripe Live Key',
    redactionTag: 'STRIPE_KEY',
    pattern: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'package_registry_token',
    label: 'Package Registry Token',
    redactionTag: 'PACKAGE_TOKEN',
    pattern: /\b(?:npm_[A-Za-z0-9]{24,}|pypi-[A-Za-z0-9_-]{24,})\b/g,
  },
  {
    kind: 'token',
    ruleId: 'jwt_token',
    label: 'Hardcoded JWT Token',
    redactionTag: 'JWT',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'token',
    ruleId: 'pem_private_key',
    label: 'PEM Private Key',
    redactionTag: 'PRIVATE_KEY',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
];

const UNIFIED_SECRET_RULES: ReadonlyArray<UnifiedSecretRule> = [
  ...SPECIFIC_TOKEN_RULES,
  {
    kind: 'bearer',
    ruleId: 'bearer_token',
    label: 'Hardcoded Bearer Token',
    redactionTag: 'BEARER_TOKEN',
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{20,})(?=$|[\s"'`,;)}\]])/g,
  },
  {
    kind: 'credential_url',
    ruleId: 'remote_db_credential_url',
    label: 'Database URL with Embedded Credentials',
    redactionTag: 'CREDENTIAL',
    pattern:
      /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/[^:\s/@]+:)([^@\s/]{6,})(@(?!127\.0\.0\.1(?::|\/|$)|localhost(?::|\/|$)|\[::1\](?::|\/|$))(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+))/gi,
  },
  {
    kind: 'credential_url',
    ruleId: 'url_basic_auth',
    label: 'URL with Embedded Basic-Auth Credentials',
    redactionTag: 'CREDENTIAL',
    pattern:
      /\b(https?:\/\/[^:\s/@]+:)([^@\s/]{3,})(@(?!127\.0\.0\.1(?::|\/|$)|localhost(?::|\/|$)|\[::1\](?::|\/|$))(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+))/gi,
  },
  {
    kind: 'quoted_assignment',
    ruleId: 'password_assignment',
    label: 'Hardcoded Password or Secret Assignment',
    redactionTag: 'SECRET',
    pattern: QUOTED_SECRET_ASSIGNMENT_RE,
  },
  {
    kind: 'unquoted_assignment',
    ruleId: 'password_assignment',
    label: 'Hardcoded Password or Secret Assignment',
    redactionTag: 'SECRET',
    pattern: UNQUOTED_SECRET_ASSIGNMENT_RE,
  },
];

function hasSpecificCredentialMatch(candidate: string): boolean {
  for (const rule of UNIFIED_SECRET_RULES) {
    if (
      rule.kind !== 'token' &&
      rule.kind !== 'bearer' &&
      rule.kind !== 'credential_url'
    ) {
      continue;
    }
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(candidate)) {
      return true;
    }
  }
  return false;
}

export function redactSecretSnippet(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 12) {
    return '***REDACTED***';
  }
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

/**
 * Single source of truth for scanning hardcoded credentials, API keys, tokens,
 * PEM private keys, credential URLs, and secret assignments across TBoat.
 */
export function scanForSecrets(text: string): SecretFinding[] {
  if (!text) return [];
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);

  const pushFinding = (ruleId: string, label: string, line: number, rawMatch: string) => {
    const snippet = redactSecretSnippet(rawMatch);
    const key = `${ruleId}:${line}:${snippet}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ ruleId, label, line, snippet });
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx]!;
    for (const rule of UNIFIED_SECRET_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        const full = match[0];
        if (rule.kind === 'token') {
          pushFinding(rule.ruleId, rule.label, lineIdx + 1, full);
          continue;
        }
        if (rule.kind === 'bearer') {
          const token = match[2] ?? '';
          if (isPlaceholderSecretValue(token)) continue;
          pushFinding(rule.ruleId, rule.label, lineIdx + 1, full);
          continue;
        }
        if (rule.kind === 'credential_url') {
          const password = match[2] ?? '';
          if (isPlaceholderSecretValue(password)) continue;
          pushFinding(rule.ruleId, rule.label, lineIdx + 1, full);
          continue;
        }
        if (rule.kind === 'quoted_assignment') {
          const key = match[2] ?? '';
          const value = match[4] ?? '';
          if (isPlaceholderSecretValue(value)) continue;
          if (isPwdFilesystemPath(key, value)) continue;
          if (hasSpecificCredentialMatch(value)) continue;
          pushFinding(rule.ruleId, rule.label, lineIdx + 1, full);
          continue;
        }
        if (rule.kind === 'unquoted_assignment') {
          const key = match[2] ?? '';
          const rawValue = match[3] ?? '';
          const trailingMatch = /([.,;:!?)]+)$/.exec(rawValue);
          const trailing = trailingMatch ? trailingMatch[1]! : '';
          const candidate = trailing ? rawValue.slice(0, -trailing.length) : rawValue;
          const matchEnd = match.index + full.length;
          if (candidate.length < 8) continue;
          if (isPlaceholderSecretValue(candidate)) continue;
          if (isPwdFilesystemPath(key, candidate)) continue;
          if (isBenignUnquotedCodeOrProse(candidate, lineText, matchEnd)) continue;
          if (hasSpecificCredentialMatch(candidate)) continue;
          pushFinding(rule.ruleId, rule.label, lineIdx + 1, full);
        }
      }
    }
  }

  return findings;
}

/**
 * Redacts all hardcoded secrets matched by the unified secret rule table,
 * reusing the exact same placeholder, path, and benign-code exemptions as `scanForSecrets`.
 */
export function redactSecretsInText(text: string): string {
  if (!text) return text;

  // Redact complete multi-line PEM private key blocks first
  const withPemRedacted = text.replace(PEM_PRIVATE_KEY_BLOCK_RE, '[REDACTED:PRIVATE_KEY]');
  const segments = withPemRedacted.split(/(\r?\n)/);

  for (let i = 0; i < segments.length; i += 2) {
    let line = segments[i]!;
    if (!line) continue;

    for (const rule of UNIFIED_SECRET_RULES) {
      rule.pattern.lastIndex = 0;
      if (rule.kind === 'token') {
        line = line.replace(rule.pattern, `[REDACTED:${rule.redactionTag}]`);
        continue;
      }
      if (rule.kind === 'bearer') {
        line = line.replace(rule.pattern, (full, prefix: string, token: string) =>
          isPlaceholderSecretValue(token) ? full : `${prefix}[REDACTED:${rule.redactionTag}]`,
        );
        continue;
      }
      if (rule.kind === 'credential_url') {
        line = line.replace(
          rule.pattern,
          (full, prefix: string, password: string, suffix: string) =>
            isPlaceholderSecretValue(password)
              ? full
              : `${prefix}[REDACTED:${rule.redactionTag}]${suffix}`,
        );
        continue;
      }
      if (rule.kind === 'quoted_assignment') {
        line = line.replace(
          rule.pattern,
          (full, prefix: string, key: string, quote: string, value: string, closingQuote: string) => {
            if (
              value.includes('[REDACTED:') ||
              isPlaceholderSecretValue(value) ||
              isPwdFilesystemPath(key, value)
            ) {
              return full;
            }
            return `${prefix}${quote}[REDACTED:${rule.redactionTag}]${closingQuote}`;
          },
        );
        continue;
      }
      if (rule.kind === 'unquoted_assignment') {
        line = line.replace(
          rule.pattern,
          (full, prefix: string, key: string, rawValue: string, offset: number, source: string) => {
            const trailingMatch = /([.,;:!?)]+)$/.exec(rawValue);
            const trailing = trailingMatch ? trailingMatch[1]! : '';
            const candidate = trailing ? rawValue.slice(0, -trailing.length) : rawValue;
            const matchEnd = offset + full.length;
            if (
              candidate.length < 8 ||
              candidate.includes('[REDACTED:') ||
              isPlaceholderSecretValue(candidate) ||
              isPwdFilesystemPath(key, candidate) ||
              isBenignUnquotedCodeOrProse(candidate, source, matchEnd)
            ) {
              return full;
            }
            return `${prefix}[REDACTED:${rule.redactionTag}]${trailing}`;
          },
        );
      }
    }

    segments[i] = line;
  }

  return segments.join('');
}
