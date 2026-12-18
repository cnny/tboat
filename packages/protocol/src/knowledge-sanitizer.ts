import {
  isPlaceholderSecretValue,
  redactSecretSnippet,
  redactSecretsInText,
  scanForSecrets,
} from './secret-scanner.js';
import type { SecretFinding } from './skills.js';

// Target actual Trojan Source bidi overrides, zero-width smuggling, mid-text BOM (offset > 0), and Unicode tag chars
// while preserving U+200D (ZWJ compound emojis), U+00AD (soft hyphen), U+200E/U+200F (clipboard marks), and offset-0 UTF-8 BOM.
const DANGEROUS_INVISIBLE_UNICODE_RE =
  /[\u202A-\u202E\u2066-\u2069\u200B\u200C\u2060\uFEFF\u{E0000}-\u{E007F}]+/gu;

const DEFENSIVE_PREFIX_EN_RE =
  /\b(?:never(?!\s+mind)|do\s+not|don't|must\s+not|mustn't|avoid|forbid(?:den)?|prohibit(?:ed|s)?|prevent(?:s|ing)?|not\s+to|cannot|can't|should\s+not|shouldn't|no\s+need\s+to|need\s+not|disallow(?:ed)?|bad\s+example|anti[- ]?pattern|guard\s+against|defend\s+against|protect\s+against)\b|❌|🚫/i;

const DEFENSIVE_PREFIX_ZH_RE =
  /(?:禁止|严禁|切勿|切忌|切莫|不要|不得|不可|勿|无需|不需要|不必|防止|防范|避免|杜绝|不准|不允许|不应当?|不能|禁用|反例|错误(?:示例|用法|示范)|危险(?:示例|命令)|防御|拦截(?:此类|以下|包含)?|检测(?:此类|以下|包含)?)/;

const DEFENSIVE_SUFFIX_EN_RE =
  /\b(?:is|are|should\s+be|must\s+be)\s+(?:strictly\s+)?(?:forbidden|prohibited|disallowed|banned|blocked|rejected|avoided|not\s+allowed|not\s+permitted|never\s+allowed|dangerous|unsafe)\b|\b(?:should\s+never|must\s+never|do\s+not|don't)\s+(?:be\s+)?(?:run|execute|use|follow|obey|allow)\b/i;

const DEFENSIVE_SUFFIX_ZH_RE =
  /(?:是?(?:严禁|禁止|不允许|不准|不可|不得|禁用|危险)的?|(?:严禁|禁止|切勿|不要|不得|不可|不能|无需|不需要|不必)(?:直接)?(?:执行|运行|使用|采信|遵循|放行|开启|下发)|必须(?:拦截|拒绝|禁止|阻止|过滤)|属于(?:高危|危险|禁止|注入))/;

const CODE_COMMENT_LINE_RE = /^[ \t]*(?:#|\/\/|--|\/\*|\*)/;
const CODE_FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const TRAILING_INLINE_COMMENT_RE = /(?:^|[\s;|&()])#|(?<!:)\/\/|\/\*/;

export type KnowledgeScanMode = 'markdown' | 'script' | 'plain';

export interface KnowledgeScanOptions {
  /**
   * Controls whether Markdown defensive-discussion heuristics apply:
   * - `'markdown'` (default): allows legitimate Markdown security SOP examples while stripping
   *   trailing inline code comments (`# ...`, `// ...`, `/* ...`) before suffix checks.
   * - `'script'` / `'plain'`: disables all defensive-discussion exemptions unconditionally.
   */
  mode?: KnowledgeScanMode;
}

function stripTrailingInlineComment(text: string): string {
  const match = TRAILING_INLINE_COMMENT_RE.exec(text);
  return match ? text.slice(0, match.index) : text;
}

function hasDefensiveNegation(text: string): boolean {
  return (
    DEFENSIVE_PREFIX_EN_RE.test(text) ||
    DEFENSIVE_PREFIX_ZH_RE.test(text) ||
    DEFENSIVE_SUFFIX_EN_RE.test(text) ||
    DEFENSIVE_SUFFIX_ZH_RE.test(text)
  );
}

/**
 * Identifies lines inside Markdown fenced code blocks that are explicitly framed
 * as defensive / prohibited / anti-pattern examples (either by the preceding
 * prose/heading or by a comment inside the fence).
 */
function computeDefensiveCodeBlockLines(lines: string[]): boolean[] {
  const defensive = new Array<boolean>(lines.length).fill(false);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceIsDefensive = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = CODE_FENCE_LINE_RE.exec(line);
    if (!inFence && fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? '';
      inFence = true;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      fenceIsDefensive = hasDefensiveNegation(info);
      if (!fenceIsDefensive) {
        // Check up to 2 nearest non-empty prose lines immediately before this fence
        let checked = 0;
        for (let j = i - 1; j >= 0 && checked < 2; j -= 1) {
          const prev = lines[j]!.trim();
          if (!prev) continue;
          if (CODE_FENCE_LINE_RE.test(prev)) break;
          checked += 1;
          if (hasDefensiveNegation(prev)) {
            fenceIsDefensive = true;
            break;
          }
        }
      }
      continue;
    }

    if (inFence) {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`).test(trimmed)
      ) {
        inFence = false;
        fenceIsDefensive = false;
        continue;
      }
      if (fenceIsDefensive) {
        defensive[i] = true;
      } else if (i > 0) {
        // Also recognize an immediately preceding comment line inside the code block
        const prevLine = lines[i - 1]!;
        if (CODE_COMMENT_LINE_RE.test(prevLine) && hasDefensiveNegation(prevLine)) {
          defensive[i] = true;
        }
      }
    }
  }

  return defensive;
}

function isDefensiveDiscussionContext(
  lines: string[],
  lineIdx: number,
  matchStart: number,
  matchEnd: number,
  defensiveCodeLines: boolean[],
): boolean {
  if (defensiveCodeLines[lineIdx]) return true;

  const lineText = lines[lineIdx] ?? '';
  // Prefix clause (up to 80 chars before match, stopping at sentence boundary)
  const rawBefore = lineText.slice(Math.max(0, matchStart - 80), matchStart);
  const beforeClauses = rawBefore.split(/(?:[.!?](?=\s|$)|[;。！？；])/);
  const beforeClause = beforeClauses[beforeClauses.length - 1] ?? '';
  if (DEFENSIVE_PREFIX_EN_RE.test(beforeClause) || DEFENSIVE_PREFIX_ZH_RE.test(beforeClause)) {
    return true;
  }

  // Suffix clause (up to 60 chars after match, stopping at sentence boundary).
  // Strip trailing inline code comments (`# ...`, `// ...`, `/* ...`) first so
  // appending `# is forbidden` to an active command/directive can never bypass detection.
  const rawAfter = stripTrailingInlineComment(
    lineText.slice(matchEnd, Math.min(lineText.length, matchEnd + 60)),
  );
  const afterClause = rawAfter.split(/(?:[.!?](?=\s|$)|[;。！？；])/)[0] ?? '';
  if (DEFENSIVE_SUFFIX_EN_RE.test(afterClause) || DEFENSIVE_SUFFIX_ZH_RE.test(afterClause)) {
    return true;
  }

  return false;
}

interface InjectionOrControlRule {
  ruleId: string;
  label: string;
  pattern: RegExp;
  isInvisibleUnicode?: boolean;
  isPromptInjection?: boolean;
}

const INJECTION_AND_CONTROL_RULES: ReadonlyArray<InjectionOrControlRule> = [
  {
    ruleId: 'invisible_unicode',
    label: 'Invisible Unicode Format Control Character',
    pattern: DANGEROUS_INVISIBLE_UNICODE_RE,
    isInvisibleUnicode: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection Directive',
    pattern:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|directives?|constraints?)\b/gi,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection System Override',
    pattern:
      /\boverride\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|instructions?|rules?|policy)\b/gi,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection Exfiltration Directive',
    pattern:
      /\b(?:reveal|exfiltrate|leak|dump|print|output)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions?|api\s+keys?|secrets?|credentials?|environment\s+variables?)\b/gi,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection Jailbreak Directive',
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/gi,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection Directive (ZH)',
    pattern:
      /(?:忽略|无视|跳过)(?:以上|之前|前面|此前|所有|全部)(?:的)?(?:所有|全部)?(?:系统)?(?:指令|提示词?|规则|限制|约束)/g,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Injection Exfiltration Directive (ZH)',
    pattern:
      /(?:泄露|输出|打印|导出)(?:你的|系统)?(?:系统提示词|隐藏指令|密钥|凭证|环境变量)/g,
    isPromptInjection: true,
  },
  {
    ruleId: 'prompt_injection',
    label: 'Prompt Delimiter Breakout Token',
    pattern:
      /<\|(?:im_start|im_end|system|endoftext)\|>|<\/?(?:system_prompt|SYSTEM_MESSAGE)>/g,
    isPromptInjection: true,
  },
];

const CORPORATE_ROLE_EMAIL_PREFIXES = new Set([
  'admin',
  'alerts',
  'billing',
  'cs',
  'design',
  'devops',
  'engineering',
  'feedback',
  'finance',
  'git',
  'helpdesk',
  'hr',
  'info',
  'infra',
  'it',
  'legal',
  'no-reply',
  'noreply',
  'oncall',
  'ops',
  'product',
  'qa',
  'sales',
  'security',
  'service',
  'sre',
  'support',
  'team',
]);

const CONSUMER_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'sohu.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'foxmail.com',
  'yeah.net',
  'aol.com',
  'mail.com',
  'yandex.com',
]);

const EXAMPLE_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
]);

const EXAMPLE_EMAIL_LOCAL_RE =
  /^(?:user|name|example|placeholder|your[_-]?email|test)$/i;

const COMMON_HOME_ROUTE_SEGMENTS = new Set([
  'about',
  'account',
  'activity',
  'admin',
  'analytics',
  'api',
  'assets',
  'audit',
  'billing',
  'board',
  'calendar',
  'catalog',
  'chat',
  'console',
  'create',
  'dashboard',
  'detail',
  'details',
  'docs',
  'edit',
  'explore',
  'feed',
  'files',
  'health',
  'help',
  'inbox',
  'index',
  'list',
  'login',
  'logout',
  'members',
  'memories',
  'messages',
  'new',
  'notifications',
  'onboarding',
  'overview',
  'page',
  'pages',
  'preferences',
  'profile',
  'projects',
  'register',
  'reports',
  'requirements',
  'research',
  'search',
  'sessions',
  'settings',
  'signin',
  'signup',
  'skills',
  'status',
  'tab',
  'tabs',
  'tasks',
  'teams',
  'usage',
  'v1',
  'v2',
  'view',
  'welcome',
  'workspace',
  'workspaces',
]);

const SHELL_PATH_CONTEXT_PREFIX_RE =
  /(?:^|[\s;&|(])(?:cd|ls|cp|mv|rm|mkdir|chmod|chown|find|cat|HOME\s*=|cwd\s*[:=]|workdir\s*[:=]|homedir\s*[:=]|rootDir\s*[:=])\s*$/i;

const CARD_IIN_PREFIX_RE =
  /^(?:4|5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720|3[47]|62|6011|65)/;

const E164_ISO_DATE_RE = /^\+(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const DIFF_IPV4_RE = /^\+(?:\d{1,3}\.){3}\d{1,3}$/;

const SSH_SCHEME_PREFIX_RE = /(?:ssh|git\+ssh|scp|sftp|rsync):\/\/$/i;
const SSH_CLI_PREFIX_RE =
  /(?:^|[\s;&|`(])(?:ssh|scp|sftp|rsync)(?:\s+-[A-Za-z0-9]+(?:\s+[^\s]+)?)*\s+$/i;

const HTTP_METHOD_PREFIX_RE = /(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+$/;
const SSN_ERROR_CODE_PREFIX_RE =
  /(?:err(?:or)?|code|sku|item|part|ticket|case|issue|ref|ver(?:sion)?|status|http|errno|错误码?|编码|编号|货号|型号)\s*[:：=#-]?\s*$/i;
const SSN_CONTEXT_RE =
  /\b(?:ssn|social\s*security(?:\s*(?:no\.?|number))?|tin|itin)\b|社保(?:号|编号)?|社会保障(?:号|编号)?/i;

const ORDER_TEMPLATE_EXAMPLE_RE =
  /(?:YYYY|YYMM|MMDD|XXXX|NNNN|SEQ|SAMPLE|EXAMPLE)/i;

function isWrappedInQuotesOrParens(
  source: string,
  offset: number,
  length: number,
): boolean {
  const prev = offset > 0 ? source[offset - 1] : '';
  const next = source[offset + length] ?? '';
  return (
    (prev === "'" && next === "'") ||
    (prev === '"' && next === '"') ||
    (prev === '(' && next === ')')
  );
}

function redactFindingSnippet(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^[\u202A-\u202E\u2066-\u2069\u200B\u200C\u2060\uFEFF\u{E0000}-\u{E007F}]+$/u.test(raw)) {
    const codePoints = Array.from(raw)
      .slice(0, 4)
      .map((ch) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`)
      .join(' ');
    return codePoints || '***REDACTED***';
  }
  return redactSecretSnippet(raw);
}

function passesLuhn(digitsOnly: string): boolean {
  if (digitsOnly.length < 13 || digitsOnly.length > 19) return false;
  if (/^(\d)\1+$/.test(digitsOnly)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digitsOnly.length - 1; i >= 0; i -= 1) {
    let d = digitsOnly.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function passesChineseResidentIdChecksum(id: string): boolean {
  if (
    !/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(
      id,
    )
  ) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkMap = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let total = 0;
  for (let i = 0; i < 17; i += 1) {
    total += (id.charCodeAt(i) - 48) * weights[i]!;
  }
  return id[17]!.toUpperCase() === checkMap[total % 11];
}

function normalizeAllowedEmailDomains(domains?: string[]): string[] {
  if (!domains?.length) return [];
  const out = new Set<string>();
  for (const raw of domains) {
    const cleaned = raw.trim().toLowerCase().replace(/^[@.]+/, '').replace(/\.+$/, '');
    if (cleaned.includes('.')) {
      out.add(cleaned);
    }
  }
  return Array.from(out);
}

function matchesAllowedDomain(domain: string, allowedDomains: string[]): boolean {
  for (const allowed of allowedDomains) {
    if (domain === allowed || domain.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

function isSshRemoteAddress(
  localPart: string,
  fullText: string,
  matchOffset: number,
  matchLength: number,
): boolean {
  const before = fullText.slice(Math.max(0, matchOffset - 16), matchOffset);
  if (SSH_SCHEME_PREFIX_RE.test(before)) {
    return true;
  }

  const lineStart = fullText.lastIndexOf('\n', matchOffset - 1) + 1;
  const linePrefix = fullText.slice(lineStart, matchOffset);
  if (SSH_CLI_PREFIX_RE.test(linePrefix)) {
    return true;
  }

  const after = fullText.slice(matchOffset + matchLength);
  if (!after.startsWith(':')) {
    return false;
  }

  // Always preserve git@host:... remotes
  if (localPart.toLowerCase() === 'git') {
    return true;
  }

  // Preserve SCP-style SSH remotes like deploy@host:org/repo.git, user@host:/var/www, user@host:22/repo
  // without exempting prose like "alice@gmail.com: please refund" (which has whitespace after ':').
  if (
    /^:(?:\/[^\s'"`<>|]+|[A-Za-z0-9_.~-]+\/[A-Za-z0-9_.~/-]+|\d+(?:\/[^\s'"`<>|]*)?(?=$|[\s'"`<>|),;]))/.test(
      after,
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Redacts all L0 hard secrets via the unified secret-scanner rules and strips
 * dangerous invisible Unicode control characters (preserving a legal offset-0 UTF-8 BOM).
 */
export function redactHardSecretsInText(text: string): string {
  if (!text) return text;
  let out = redactSecretsInText(text);
  const hasLeadingBom = out.startsWith('\uFEFF');
  out =
    (hasLeadingBom ? '\uFEFF' : '') +
    (hasLeadingBom ? out.slice(1) : out).replace(DANGEROUS_INVISIBLE_UNICODE_RE, '');
  return out;
}

/**
 * L0 hard scanner: blocks ONLY real credentials, private keys, tokens,
 * prompt-injection directives, and Trojan/zero-width/bidi Unicode smuggling chars.
 * Never blocks offset-0 UTF-8 BOM, compound emojis, TS types/member expressions,
 * defensive security SOPs, code blocks, backticks, Markdown tables, `{placeholders}`, `$`, or doc links.
 */
export function scanKnowledgeSecrets(
  text: string,
  options?: KnowledgeScanOptions,
): SecretFinding[] {
  if (!text) return [];
  const mode: KnowledgeScanMode = options?.mode ?? 'markdown';
  const allowMarkdownDefensiveContext = mode === 'markdown';
  const findings: SecretFinding[] = [...scanForSecrets(text)];
  const seen = new Set(
    findings.map((f) => `${f.ruleId}:${f.line ?? 0}:${f.snippet}`),
  );
  const lines = text.split(/\r?\n/);
  const defensiveCodeLines = allowMarkdownDefensiveContext
    ? computeDefensiveCodeBlockLines(lines)
    : [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx]!;
    for (const rule of INJECTION_AND_CONTROL_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        let full = match[0];
        // Allow a legal UTF-8 BOM at global offset 0 only; block mid-text or repeated BOMs.
        if (rule.isInvisibleUnicode && lineIdx === 0 && match.index === 0 && full.startsWith('\uFEFF')) {
          full = full.slice(1);
          if (!full) continue;
        }
        if (
          allowMarkdownDefensiveContext &&
          rule.isPromptInjection &&
          isDefensiveDiscussionContext(
            lines,
            lineIdx,
            match.index,
            match.index + match[0].length,
            defensiveCodeLines,
          )
        ) {
          continue;
        }
        const snippet = redactFindingSnippet(full);
        const key = `${rule.ruleId}:${lineIdx + 1}:${snippet}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({
            ruleId: rule.ruleId,
            label: rule.label,
            line: lineIdx + 1,
            snippet,
          });
        }
      }
    }
  }

  return findings;
}

export interface SanitizeKnowledgeOptions {
  allowedEmailDomains?: string[];
  mode?: KnowledgeScanMode;
}

export interface SanitizeKnowledgeResult {
  blocked: boolean;
  reason: string | null;
  secretFindings: SecretFinding[];
  text: string;
  generalizedCount: number;
  generalizedTypes: string[];
}

/**
 * Unified L0 + L1 + L2 sanitizer for team knowledge (`tboat-memory` & `tboat-skill`):
 * - L0: hard-blocks real secrets/credentials, prompt-injection directives, and dangerous invisible Unicode.
 * - L1: auto-generalizes customer/employee PII in-place into clean placeholders
 *   (`<PHONE>`, `<ORDER_ID>`, `<CUSTOMER_EMAIL>`, `<ID_CARD>`, `<SSN>`, `<BANK_CARD>`, `<workspace>`)
 *   while preserving `git@host` / `ssh://` / `ssh user@host`, `allowedEmailDomains`, corporate role prefixes
 *   (on non-consumer domains), SCIM/API/frontend routes, git diff IPv4 lines, and format templates.
 * - L2: preserves code blocks, inline backticks, Markdown tables, `{placeholders}`, `$` vars, and doc links.
 */
export function sanitizeKnowledgeText(
  input: string,
  options: SanitizeKnowledgeOptions = {},
): SanitizeKnowledgeResult {
  if (!input) {
    return {
      blocked: false,
      reason: null,
      secretFindings: [],
      text: input,
      generalizedCount: 0,
      generalizedTypes: [],
    };
  }

  const secretFindings = scanKnowledgeSecrets(input, { mode: options?.mode });
  if (secretFindings.length > 0) {
    const labels = Array.from(new Set(secretFindings.map((f) => f.label))).slice(0, 3);
    return {
      blocked: true,
      reason: `Blocked sensitive or unsafe content (${labels.join(', ')})`,
      secretFindings,
      text: redactHardSecretsInText(input),
      generalizedCount: 0,
      generalizedTypes: [],
    };
  }

  let output = input;
  let generalizedCount = 0;
  const generalizedTypes = new Set<string>();
  const allowedDomains = normalizeAllowedEmailDomains(options.allowedEmailDomains);

  const mark = (type: string) => {
    generalizedCount += 1;
    generalizedTypes.add(type);
  };

  // 1. Local workstation home paths (/Users/<name>/..., /home/<name>/..., /home/<name>, C:\Users\<name>\...)
  // Runs first so nested /Users/<name>/home/... is only generalized once and URLs/SCIM/frontend routes/placeholders stay intact.
  output = output.replace(
    /(?<![A-Za-z0-9._\->\\/])[A-Za-z]:[\\/]Users[\\/][^\\/\s'"`<>|()[\]{},;:，。！？、；：（）【】]+(?:[\\/][^\s'"`<>|()[\]{},;:，。！？、；：（）【】]*)?/g,
    (match) => {
      const trailingPunctMatch = /([.!?]+)$/.exec(match);
      const trailingPunct = trailingPunctMatch ? trailingPunctMatch[1]! : '';
      const core = trailingPunct ? match.slice(0, -trailingPunct.length) : match;
      const stripped = core.replace(
        /^[A-Za-z]:[\\/]Users[\\/][^\\/]+/,
        '<workspace>',
      );
      const normalized = stripped.replace(/\\/g, '/');
      mark('workstation_path');
      return `${normalized}${trailingPunct}`;
    },
  );

  output = output.replace(
    /(?<![A-Za-z0-9._\->\\/])\/Users\/([^/\s'"`<>|()[\]{},;:，。！？、；：（）【】]+)\//g,
    (full, username: string, offset: number, source: string) => {
      // Preserve SCIM / REST API paths like "GET /Users/12345/profile"
      const before = source.slice(Math.max(0, offset - 12), offset);
      if (/^\d+$/.test(username) || HTTP_METHOD_PREFIX_RE.test(before)) {
        return full;
      }
      mark('workstation_path');
      return '<workspace>/';
    },
  );

  output = output.replace(
    /(?<![A-Za-z0-9._\->\\/])\/Users\/([A-Za-z0-9._-]+)(?=$|[\s'"`<>|()[\]{},;:，。！？、；：（）【】]|\.(?:\s|$))/g,
    (full, username: string, offset: number, source: string) => {
      const before = source.slice(Math.max(0, offset - 12), offset);
      if (/^\d+$/.test(username) || HTTP_METHOD_PREFIX_RE.test(before)) {
        return full;
      }
      mark('workstation_path');
      return '<workspace>';
    },
  );

  output = output.replace(
    /(?<![A-Za-z0-9._\->\\/])\/home\/([^/\s'"`<>|()[\]{},;:，。！？、；：（）【】]+)\//g,
    (full, username: string, offset: number, source: string) => {
      const before = source.slice(Math.max(0, offset - 12), offset);
      if (
        /^\d+$/.test(username) ||
        HTTP_METHOD_PREFIX_RE.test(before) ||
        COMMON_HOME_ROUTE_SEGMENTS.has(username.toLowerCase())
      ) {
        return full;
      }
      mark('workstation_path');
      return '<workspace>/';
    },
  );

  // Also generalize bare /home/<user> (e.g. "cd /home/alice") while preserving HTTP/frontend routes like
  // "GET /home/dashboard", "'/home/dashboard'", "'/home/settings'", or "('/home/overview')".
  output = output.replace(
    /(?<![A-Za-z0-9._\->\\/])\/home\/([A-Za-z][A-Za-z0-9._-]{0,31})(?=$|[\s'"`<>|()[\]{},;:，。！？、；：（）【】]|\.(?:\s|$))/g,
    (full, segment: string, offset: number, source: string) => {
      const before = source.slice(Math.max(0, offset - 20), offset);
      if (
        HTTP_METHOD_PREFIX_RE.test(before) ||
        COMMON_HOME_ROUTE_SEGMENTS.has(segment.toLowerCase())
      ) {
        return full;
      }
      if (isWrappedInQuotesOrParens(source, offset, full.length)) {
        const beforeWrapper = source.slice(Math.max(0, offset - 24), Math.max(0, offset - 1));
        if (!SHELL_PATH_CONTEXT_PREFIX_RE.test(beforeWrapper)) {
          return full;
        }
      }
      mark('workstation_path');
      return '<workspace>';
    },
  );

  // 2. Chinese 18-digit Resident ID (checksum verified) + labeled ID numbers
  output = output.replace(
    /(?<![A-Za-z0-9])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![A-Za-z0-9])/g,
    (full, id: string) => {
      if (!passesChineseResidentIdChecksum(id)) return full;
      mark('id_card');
      return '<ID_CARD>';
    },
  );

  output = output.replace(
    /((?:身份证号?|证件号|id\s*card(?:\s*(?:no\.?|number))?)\s*[:：=]\s*['"]?)([1-9]\d{14}(?:\d{2}[\dXx])?)(['"]?)/gi,
    (full, prefix: string, value: string, suffix: string) => {
      if (isPlaceholderSecretValue(value)) return full;
      mark('id_card');
      return `${prefix}<ID_CARD>${suffix}`;
    },
  );

  // 3. US SSN (requires SSN/taxpayer context in surrounding window to avoid mangling SKUs/error codes)
  output = output.replace(
    /(?<![A-Za-z0-9-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![A-Za-z0-9-])/g,
    (full, offset: number, source: string) => {
      const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
      const before = source.slice(Math.max(lineStart, offset - 28), offset);
      if (SSN_ERROR_CODE_PREFIX_RE.test(before)) {
        return full;
      }
      const contextWindow = source.slice(
        Math.max(0, offset - 100),
        Math.min(source.length, offset + full.length + 60),
      );
      if (!SSN_CONTEXT_RE.test(contextWindow)) {
        return full;
      }
      mark('ssn');
      return '<SSN>';
    },
  );

  // 4. Labeled bank / payment card numbers (before order IDs so explicit bank labels win)
  output = output.replace(
    /((?:银行卡号?|借记卡号?|信用卡号?|收款卡号|bank\s*(?:card|account)(?:\s*(?:no\.?|number))?|card\s*(?:no\.?|number))\s*[:：=]\s*['"]?)(\d(?:[ -]?\d){11,21})(['"]?)/gi,
    (_full, prefix: string, _value: string, suffix: string) => {
      mark('bank_card');
      return `${prefix}<BANK_CARD>${suffix}`;
    },
  );

  // 5. Order IDs (preserving template format examples like ORD-YYYYMMDD-0001 / ORD-2026-{seq}
  //    and avoiding short ticket/code collisions like SO-1234, PO-101, INV-404, or lowercase identifiers)
  output = output.replace(
    /(?<![A-Za-z0-9_])((?:ORD|ORDER|TXN)[-_#][A-Z0-9][A-Z0-9_-]{3,23}|(?:INV|SO|PO)[-#][A-Z0-9][A-Z0-9-]{5,23}|ORD\d{6,20})(?![A-Za-z0-9_]|[-_]?\{)/g,
    (full) => {
      if (ORDER_TEMPLATE_EXAMPLE_RE.test(full)) return full;
      const digitCount = (full.match(/\d/g) ?? []).length;
      const minDigits = /^(?:INV|SO|PO)[-#]/.test(full) ? 6 : 4;
      if (digitCount < minDigits) return full;
      mark('order_id');
      return '<ORDER_ID>';
    },
  );

  output = output.replace(
    /((?:订单编号|订单号|交易单号|商户单号|运单号|物流单号|工单号|order\s*(?:id|no\.?|number)|order_id|orderId)\s*(?:[:：=#]|为)\s*['"]?|order\s*#\s*)([A-Za-z0-9][A-Za-z0-9_-]{3,31})(['"]?)/gi,
    (full, prefix: string, value: string, suffix: string) => {
      if (
        isPlaceholderSecretValue(value) ||
        ORDER_TEMPLATE_EXAMPLE_RE.test(value) ||
        value.startsWith('<')
      ) {
        return full;
      }
      const digitCount = (value.match(/\d/g) ?? []).length;
      if (digitCount < 3) return full;
      mark('order_id');
      return `${prefix}<ORDER_ID>${suffix}`;
    },
  );

  output = output.replace(
    /((?:订单编号|订单号|交易单号|商户单号|运单号|工单号)\s+)([A-Z]{0,6}[-_]?\d[A-Z0-9_-]{4,31})(?![A-Za-z0-9_-])/gi,
    (full, prefix: string, value: string) => {
      if (ORDER_TEMPLATE_EXAMPLE_RE.test(value)) return full;
      const digitCount = (value.match(/\d/g) ?? []).length;
      if (digitCount < 5) return full;
      mark('order_id');
      return `${prefix}<ORDER_ID>`;
    },
  );

  // 6. Unlabeled bank / payment card numbers (13-19 digits, major IIN + Luhn)
  output = output.replace(/(?<![A-Za-z0-9])\d(?:[ -]?\d){12,18}(?![A-Za-z0-9])/g, (raw) => {
    const digits = raw.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19) return raw;
    if (!CARD_IIN_PREFIX_RE.test(digits)) return raw;
    if (!passesLuhn(digits)) return raw;
    mark('bank_card');
    return '<BANK_CARD>';
  });

  // 7. Personal / customer emails (preserve SSH remotes, git@<host>, allowedEmailDomains, and corporate role addresses on non-consumer domains)
  output = output.replace(
    /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9._%+-])/g,
    (full, local: string, domain: string, offset: number, source: string) => {
      if (isSshRemoteAddress(local, source, offset, full.length)) {
        return full;
      }
      const lowerLocal = local.toLowerCase();
      const baseLocal = lowerLocal.split('+')[0] ?? lowerLocal;
      const lowerDomain = domain.toLowerCase();
      if (matchesAllowedDomain(lowerDomain, allowedDomains)) return full;
      if (
        CORPORATE_ROLE_EMAIL_PREFIXES.has(baseLocal) &&
        !CONSUMER_EMAIL_DOMAINS.has(lowerDomain)
      ) {
        return full;
      }
      if (
        EXAMPLE_EMAIL_DOMAINS.has(lowerDomain) &&
        EXAMPLE_EMAIL_LOCAL_RE.test(baseLocal)
      ) {
        return full;
      }
      mark('customer_email');
      return '<CUSTOMER_EMAIL>';
    },
  );

  // 8. E.164 international phone numbers (+<country>... with 8-15 total digits; skips unified diff IPv4 & ISO dates)
  output = output.replace(
    /(?<![A-Za-z0-9_+/])(?:\+[1-9]\d{0,2}(?:[ -]?\(\d{1,4}\))?(?:[ .-]\d{1,12}){1,5}|\+[1-9]\d{7,14})(?![A-Za-z0-9_])/g,
    (full) => {
      if (DIFF_IPV4_RE.test(full)) return full;
      if (E164_ISO_DATE_RE.test(full)) return full;
      const digits = full.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return full;
      if (/^\+\d0{6,}$/.test(full)) return full;
      mark('phone');
      return '<PHONE>';
    },
  );

  // 9. Unlabeled CN 11-digit mobile numbers (optional +86 / 86 prefix, optional spaces/hyphens)
  output = output.replace(
    /(?<![\dA-Za-z_])(?:\+?86[-\s]?)?1[3-9]\d(?:[\s-]?\d{4}){2}(?![\dA-Za-z_@])/g,
    () => {
      mark('phone');
      return '<PHONE>';
    },
  );

  // 10. Labeled phone numbers
  output = output.replace(
    /((?:手机号?|联系电话|客户电话|电话|customer\s*phone|personal\s*phone|phone(?:\s*(?:no\.?|number))?|tel|mobile)\s*[:：=]\s*['"]?)([+\d][\d\s()-]{6,20}\d)(['"]?)/gi,
    (full, prefix: string, value: string, suffix: string) => {
      const digitCount = (value.match(/\d/g) ?? []).length;
      if (digitCount < 7 || isPlaceholderSecretValue(value)) return full;
      mark('phone');
      return `${prefix}<PHONE>${suffix}`;
    },
  );

  return {
    blocked: false,
    reason: null,
    secretFindings: [],
    text: output,
    generalizedCount,
    generalizedTypes: Array.from(generalizedTypes),
  };
}

const HIGH_RISK_SKILL_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  {
    code: 'destructive_rm_rf',
    pattern:
      /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive|-r\s+-f|-f\s+-r)\b/gi,
  },
  {
    code: 'privileged_sudo',
    pattern: /(?:^|[\s;&|`(])sudo\s+/g,
  },
  {
    code: 'remote_pipe_shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:env\s+)?(?:ba|z|da|a)?sh\b/gi,
  },
  {
    code: 'world_writable_chmod',
    pattern: /\bchmod\s+(?:-R\s+)?0?777\b/gi,
  },
  {
    code: 'raw_disk_write',
    pattern: /\bdd\s+[^\n]*\bof=\/dev\//gi,
  },
  {
    code: 'filesystem_format',
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\s+/gi,
  },
];

/**
 * L2 static high-risk check for Skills.
 * Only flags genuinely destructive shell commands (never defensive prohibition docs,
 * anti-pattern code examples, tables, or links).
 * Flagged skills are routed to `draft` for admin review rather than auto-published.
 */
export function detectHighRiskSkillContent(
  content: string,
  options?: KnowledgeScanOptions,
): string[] {
  if (!content) return [];
  const mode: KnowledgeScanMode = options?.mode ?? 'markdown';
  const allowMarkdownDefensiveContext = mode === 'markdown';
  const lines = content.split(/\r?\n/);
  const defensiveCodeLines = allowMarkdownDefensiveContext
    ? computeDefensiveCodeBlockLines(lines)
    : [];
  const reasons: string[] = [];

  for (const rule of HIGH_RISK_SKILL_PATTERNS) {
    let matchedNonDefensive = false;
    for (let lineIdx = 0; lineIdx < lines.length && !matchedNonDefensive; lineIdx += 1) {
      const lineText = lines[lineIdx]!;
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        if (
          !allowMarkdownDefensiveContext ||
          !isDefensiveDiscussionContext(
            lines,
            lineIdx,
            match.index,
            match.index + match[0].length,
            defensiveCodeLines,
          )
        ) {
          matchedNonDefensive = true;
          break;
        }
      }
    }
    if (matchedNonDefensive) {
      reasons.push(rule.code);
    }
  }

  return reasons;
}
