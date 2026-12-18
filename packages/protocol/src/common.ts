import { z } from 'zod';

export const IdSchema = z.string().min(1);
export const IsoDateTimeSchema = z.string().min(1);

/**
 * String-aware boolean schema for HTTP query parameters.
 * Unlike `z.coerce.boolean()` (which turns `"false"` into `true`), this maps:
 * - booleans directly
 * - `'true' | '1' | 'yes'` (case-insensitive) -> `true`
 * - `'false' | '0' | 'no' | ''` (case-insensitive) -> `false`
 * - `1` -> `true`, `0` -> `false`
 * Any other value fails Zod boolean validation.
 */
export const QueryBooleanSchema = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      return true;
    }
    if (
      normalized === 'false' ||
      normalized === '0' ||
      normalized === 'no' ||
      normalized === ''
    ) {
      return false;
    }
  }
  return value;
}, z.boolean());

const BuiltinAgentSchema = z.enum([
  'codex', 'antigravity', 'claude', 'hermes', 'workbuddy', 'qoder', 'cursor',
  'opencode', 'copilot', 'kimi', 'kiro',
]);
export type BuiltinAgentKind = z.infer<typeof BuiltinAgentSchema>;
export type CustomAgentKind = `acp-${string}`;
const CUSTOM_AGENT_ID = /acp-[\p{L}\p{N}][\p{L}\p{N}_.-]{0,39}/u;
const CUSTOM_AGENT_KIND = new RegExp(`^${CUSTOM_AGENT_ID.source}$`, 'u');

// Only a stable name travels with a session. Launch details stay in local settings.
export function isCustomAgentKind(value: unknown): value is CustomAgentKind {
  return typeof value === 'string' && CUSTOM_AGENT_KIND.test(value);
}

export const AgentKindSchema = z.union([BuiltinAgentSchema, z.custom<CustomAgentKind>(isCustomAgentKind)]);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const AGENT_KINDS = BuiltinAgentSchema.options;
export const AGENT_NAMES: Record<BuiltinAgentKind, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
  qoder: 'Qoder',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
  kimi: 'Kimi Code',
  kiro: 'Kiro',
};

export function agentName(kind: AgentKind): string {
  return isCustomAgentKind(kind) ? kind.slice(4) : AGENT_NAMES[kind];
}

export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === 'string' && (Object.hasOwn(AGENT_NAMES, value) || isCustomAgentKind(value));
}

export const ReasoningEffortSchema = z.enum([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const REQUIREMENT_BOT_ID = 'tboat-requirement-bot';
export const REQUIREMENT_BOT_HANDLE = 'bot';

export const TeamRoleSchema = z.enum(['owner', 'admin', 'member', 'viewer']);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const TEAM_ROLE_RANK: Record<TeamRole, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

export function hasMinimumRole(role: TeamRole, minimumRole: TeamRole): boolean {
  return TEAM_ROLE_RANK[role] >= TEAM_ROLE_RANK[minimumRole];
}

export const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const AuditLogSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  actorUserId: IdSchema.nullable().optional(),
  actorDisplayName: z.string().nullable().optional(),
  actorNodeId: IdSchema.nullable().optional(),
  action: z.string().min(1),
  resourceType: z.string().min(1),
  resourceId: z.string().nullable().optional(),
  metadata: z.record(z.unknown()).default({}),
  createdAt: IsoDateTimeSchema,
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{1,99}$/;

export interface AgentMentionParseResult {
  mentioned: boolean;
  targetAgentKind: AgentKind | null;
  rawMentions: string[];
}

function stripMarkdownCodeForMentionScan(content: string): string {
  if (!content.includes('`') && !content.includes('~')) return content;
  // Strip fenced code blocks (``` or ~~~) first, then inline backtick code spans.
  let stripped = content.replace(
    /(^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*(?:\r?\n[\s\S]*?(?:\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)|$))/g,
    '$1 ',
  );
  stripped = stripped.replace(/(`+)([\s\S]*?)\1/g, ' ');
  return stripped;
}

const AGENT_MENTION_REGEX = new RegExp(
  String.raw`(?:^|[\s(（【\[,，。!！?？:;；])@((?:${AGENT_KINDS.join('|')}|agy|agent)\b|${CUSTOM_AGENT_ID.source}(?![\p{L}\p{N}_.-]))`, 'giu',
);

export function extractAgentMentions(content: string): AgentMentionParseResult {
  const scannable = stripMarkdownCodeForMentionScan(content);
  const rawMentions: string[] = [];
  let targetAgentKind: AgentKind | null = null;
  let match: RegExpExecArray | null;

  AGENT_MENTION_REGEX.lastIndex = 0;
  while ((match = AGENT_MENTION_REGEX.exec(scannable)) !== null) {
    const token = isCustomAgentKind(match[1]) ? match[1] : match[1].toLowerCase();
    rawMentions.push(`@${token}`);
    if (!targetAgentKind) {
      if (isAgentKind(token)) targetAgentKind = token;
      else if (token === 'agy') targetAgentKind = 'antigravity';
    }
  }

  return {
    mentioned: rawMentions.length > 0,
    targetAgentKind,
    rawMentions: Array.from(new Set(rawMentions)),
  };
}

export interface GroupMentionParseResult {
  botMentioned: boolean;
  agentMentioned: boolean;
  targetAgentKind: AgentKind | null;
  rawMentions: string[];
}

const BOT_LATIN_MENTION_REGEX =
  /(?:^|[\s(（【\[,，。!！?？:;；])@(bot|tboat-bot|tboat_bot|tboat-assistant|tboat)(?=$|[\s)）】\],，。!！?？:;；/]|[^\w.-])/gi;
const BOT_CJK_MENTION_REGEX =
  /(?:^|[\s(（【\[,，。!！?？:;；])@(tboat\s*助手|需求助手|助手)(?=$|[\s,，。！？!?：:;；、()（）[\]【】<>《》「」『』"'/\\|~+=])/gi;

export function extractGroupMentions(content: string): GroupMentionParseResult {
  const scannable = stripMarkdownCodeForMentionScan(content);
  const agentResult = extractAgentMentions(scannable);
  const rawMentions: string[] = [...agentResult.rawMentions];
  let botMentioned = false;
  let match: RegExpExecArray | null;

  BOT_LATIN_MENTION_REGEX.lastIndex = 0;
  while ((match = BOT_LATIN_MENTION_REGEX.exec(scannable)) !== null) {
    botMentioned = true;
    rawMentions.push(`@${match[1].toLowerCase()}`);
  }

  BOT_CJK_MENTION_REGEX.lastIndex = 0;
  while ((match = BOT_CJK_MENTION_REGEX.exec(scannable)) !== null) {
    botMentioned = true;
    rawMentions.push(`@${match[1].replace(/\s+/g, ' ').trim()}`);
  }

  return {
    botMentioned,
    agentMentioned: agentResult.mentioned,
    targetAgentKind: agentResult.targetAgentKind,
    rawMentions: Array.from(new Set(rawMentions)),
  };
}

export const CANONICAL_GIT_REMOTE_REGEX =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/[\p{L}\p{N}._~%+/-]+$/u;

const LOCAL_GIT_REMOTE_PATH_RE = /^(?:\/|~|\.\.?[\\/]|[A-Za-z]:[\\/]|\\\\|file:\/\/|ext::)/i;
const NETWORK_GIT_SCHEME_RE = /^(?:https?|ssh|git):\/\//i;
// Matches SCP-like syntax with explicit user: `git@host:org/repo.git`, `git@host:/org/repo.git`, `git@host:2222:org/repo.git`
const SCP_USER_GIT_REMOTE_RE =
  /^[^@/\s:]+@([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?):(?:(\d{1,5}):)?(\/?[^\s\\]+)$/;
// Matches schemeless `host:port/org/repo.git` (dotted host, e.g. `gitlab.corp.com:8443/org/repo.git`)
const HOST_PORT_GIT_REMOTE_RE =
  /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?):(\d{1,5})\/([^\s\\]+)$/;
// Matches `host:org/repo.git` or `host:/org/repo.git` (dotted host, never Windows drive letters)
const SCP_HOST_GIT_REMOTE_RE =
  /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?):(\/?[^\s\\]+)$/;

function isValidPortNumber(portStr: string): boolean {
  const port = Number.parseInt(portStr, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function cleanGitRepoPath(rawPath: string): string {
  return rawPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

function hasPathTraversalSegment(repoPath: string): boolean {
  return repoPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

/**
 * Normalizes a Git remote URL (SSH, HTTPS, SCP-like, with or without .git suffix)
 * into a canonical lowercase identifier such as `github.com/org/repo`.
 * Returns an empty string when input is empty, a local filesystem path, or unparseable.
 */
export function normalizeGitRemote(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || LOCAL_GIT_REMOTE_PATH_RE.test(trimmed)) {
    return '';
  }

  // Handle standard URL syntax: https://..., http://..., ssh://git@..., git://...
  if (trimmed.includes('://')) {
    if (!NETWORK_GIT_SCHEME_RE.test(trimmed)) {
      return '';
    }
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const repoPath = cleanGitRepoPath(parsed.pathname);
      return host && repoPath && !hasPathTraversalSegment(repoPath)
        ? `${host}/${repoPath}`
        : '';
    } catch {
      return '';
    }
  }

  // Handle SCP-like syntax with explicit user: git@github.com:org/repo.git, git@host:/org/repo.git, git@host:2222:org/repo.git
  const scpUserMatch = SCP_USER_GIT_REMOTE_RE.exec(trimmed);
  if (scpUserMatch) {
    const host = scpUserMatch[1]!.toLowerCase();
    const port = scpUserMatch[2];
    if (port && !isValidPortNumber(port)) return '';
    const repoPath = cleanGitRepoPath(scpUserMatch[3]!);
    return repoPath && !hasPathTraversalSegment(repoPath) ? `${host}/${repoPath}` : '';
  }

  // Handle schemeless host:port/org/repo.git (requires dotted host)
  const hostPortMatch = HOST_PORT_GIT_REMOTE_RE.exec(trimmed);
  if (hostPortMatch && hostPortMatch[1]!.includes('.') && isValidPortNumber(hostPortMatch[2]!)) {
    const host = hostPortMatch[1]!.toLowerCase();
    const repoPath = cleanGitRepoPath(hostPortMatch[3]!);
    return repoPath && !hasPathTraversalSegment(repoPath) ? `${host}/${repoPath}` : '';
  }

  // Handle SCP-like syntax without user (requires dotted host, never Windows drive letters)
  const scpHostMatch = SCP_HOST_GIT_REMOTE_RE.exec(trimmed);
  if (scpHostMatch && scpHostMatch[1]!.includes('.')) {
    const host = scpHostMatch[1]!.toLowerCase();
    const repoPath = cleanGitRepoPath(scpHostMatch[2]!);
    return repoPath && !hasPathTraversalSegment(repoPath) ? `${host}/${repoPath}` : '';
  }

  if (trimmed.includes(':')) {
    return '';
  }

  // Fallback for already-normalized canonical strings like `github.com/org/repo`
  const cleaned = cleanGitRepoPath(trimmed);
  return cleaned && !hasPathTraversalSegment(cleaned) ? cleaned : '';
}

export interface ParseNetworkGitRemoteOptions {
  /**
   * When true, also accepts an already-normalized canonical network identifier
   * whose host contains a dot (e.g. `github.com/org/repo`), while still rejecting
   * local paths (`/Users/...`, `~/...`, `C:\...`, `file://...`) and bare non-FQDN paths.
   * Defaults to `false` (requires explicit `https://`/`http://`/`ssh://`/`git://` or SCP syntax).
   */
  allowCanonical?: boolean;
}

/**
 * Validates that a Git remote is a network repository (never a local path or `file://` URL)
 * and returns its canonical lowercase identifier (`host/org/repo`), or `null` when invalid.
 */
export function parseNetworkGitRemote(
  raw: string | null | undefined,
  options?: ParseNetworkGitRemoteOptions,
): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.length > 500 || /\s/.test(trimmed)) return null;
  if (LOCAL_GIT_REMOTE_PATH_RE.test(trimmed)) return null;

  let hasNetworkSyntax =
    NETWORK_GIT_SCHEME_RE.test(trimmed) || SCP_USER_GIT_REMOTE_RE.test(trimmed);
  if (!hasNetworkSyntax) {
    const hp = HOST_PORT_GIT_REMOTE_RE.exec(trimmed);
    if (hp && hp[1]!.includes('.') && isValidPortNumber(hp[2]!)) {
      hasNetworkSyntax = true;
    } else {
      const sh = SCP_HOST_GIT_REMOTE_RE.exec(trimmed);
      if (sh && sh[1]!.includes('.')) {
        hasNetworkSyntax = true;
      }
    }
  }

  if (!hasNetworkSyntax) {
    if (!options?.allowCanonical) return null;
    if (trimmed.includes('://') || trimmed.includes(':')) return null;
  }

  const normalized = normalizeGitRemote(trimmed);
  if (!normalized || normalized.length > 500 || !CANONICAL_GIT_REMOTE_REGEX.test(normalized)) {
    return null;
  }

  const slashIdx = normalized.indexOf('/');
  const host = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '';
  const repoPath = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : '';
  if (!host || !repoPath || hasPathTraversalSegment(repoPath)) {
    return null;
  }
  if (!hasNetworkSyntax && !host.includes('.')) {
    return null;
  }

  return normalized;
}

export function isNetworkGitRemote(
  raw: string | null | undefined,
  options?: ParseNetworkGitRemoteOptions,
): boolean {
  return parseNetworkGitRemote(raw, options) !== null;
}
