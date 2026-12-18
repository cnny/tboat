import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  isPersonalMemoryId,
  KNOWLEDGE_SEARCH_MAX_LIMIT,
  MEMORY_GET_BATCH_MAX,
  MEMORY_SUMMARIES_MAX_LIMIT,
  MEMORY_SUMMARY_MAX_CHARS,
  MemoryCategorySchema,
  normalizeMemorySummary
} from '@tboat/protocol'
import type { TboatMcpEnv, TboatMemoryIndexEntry } from '../../shared/types.js'
import {
  sanitizePersonalSkillSlug,
  type PersonalKnowledgeStore
} from '../personal/store.js'

export type LocalKnowledgeSessionMode =
  | 'personal_only'
  | 'enterprise_direct'
  | 'enterprise_shared_only'

export interface LocalKnowledgeMcpConfig {
  baseUrl: string
  memoryMcpUrl: string
  skillMcpUrl: string
  /** Strictly per-session Bearer token bound to `(sessionId, mode, spaceKey)` */
  token: string
  /** Whether local personal memory/skills are allowed for this session binding */
  allowPersonal: boolean
  mode: LocalKnowledgeSessionMode
}

export interface LocalKnowledgeMcpConnectionInfo {
  baseUrl: string
  memoryMcpUrl: string
  skillMcpUrl: string
}

export interface OfflineSessionMemoryScope {
  projectId?: string | null
  projectIds?: string[]
  projectNameById?: Record<string, string>
  departmentIds?: string[]
}

export interface LocalKnowledgeMcpRouterOptions {
  personalStore: PersonalKnowledgeStore
  /** Resolve latest enterprise work-session MCP env (`{ TBOAT_MCP_URL, TBOAT_MCP_TOKEN }`) for a session or space */
  resolveEnterpriseMcpEnv?: (input: {
    sessionId?: string | null
    spaceKey: string
    mode: LocalKnowledgeSessionMode
  }) => Promise<TboatMcpEnv | null>
  /** Offline read-only fallback: locally cached team memory index entries for a space */
  getOfflineMemoryEntries?: (spaceKey: string) => TboatMemoryIndexEntry[]
  /** Optional session scope resolver for filtering offline `enterprise_direct` memory cache */
  getSessionOfflineScope?: (
    sessionId: string,
    spaceKey: string
  ) => Promise<OfflineSessionMemoryScope | null> | OfflineSessionMemoryScope | null
  /** Optional translator from local Desktop ProjectStore ID to canonical Enterprise projectId / gitRemote */
  resolveProjectSelector?: (input: {
    selector: string
    spaceKey: string
    mode: LocalKnowledgeSessionMode
  }) => Promise<string | null> | string | null
  serverVersion?: string
  /** Optional callback when proxying hits a network/5xx outage so EnterpriseBridge can degrade promptly */
  onServerOutage?: (reason: string) => void
  /** Injectable fetch for unit tests */
  fetchFn?: typeof fetch
}

interface TokenBinding {
  mode: LocalKnowledgeSessionMode
  allowPersonal: boolean
  spaceKey: string
  sessionId: string
  tokenDigest: Buffer
}

type ServerProxyOutcome =
  | { status: 'ok'; data: Record<string, unknown> }
  | { status: 'server_error'; data: Record<string, unknown> }
  | { status: 'offline'; error: string; message: string }

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const MAX_BODY_BYTES = 1024 * 1024
const VALID_SOURCES = new Set<string>(['autonomous', 'pre_compact', 'explicit'])
const VALID_CATEGORIES = new Set<string>(MemoryCategorySchema.options)
const VALID_ENFORCEMENT_MODES = new Set<string>(['optional', 'mandatory'])

/**
 * Fail-closed resolver used by Desktop main process when forwarding `LocalKnowledgeMcpRouter` calls:
 * - For `enterprise_shared_only` (group chats / Requirement Bot / scheduled / peerTask): NEVER falls back
 *   to the unscoped host `nodeToken` (which would drop group scoping and leak host-user departments/projects!).
 * - For `enterprise_direct`: uses the session's frozen work-session token if available, with host fallback only when no session exists.
 */
export async function resolveScopedEnterpriseProxyEnv(options: {
  mode: LocalKnowledgeSessionMode
  sessionId?: string | null
  resolveSessionWorkEnv: (sessionId: string) => Promise<TboatMcpEnv | null>
  getHostFallbackEnv: () => TboatMcpEnv | null
}): Promise<TboatMcpEnv | null> {
  if (options.mode === 'personal_only') return null
  if (options.sessionId) {
    const env = await options.resolveSessionWorkEnv(options.sessionId).catch(() => null)
    if (env) return env
  }
  // Security boundary: NEVER fall back to unscoped host nodeToken for shared-only (group/bot) sessions!
  if (options.mode === 'enterprise_shared_only') return null
  return options.getHostFallbackEnv()
}

function coerceConditionEntry(raw: unknown): { key: string; value: string } | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as { key?: unknown; value?: unknown }
    const k = typeof rec.key === 'string' ? rec.key.trim().slice(0, 80) : ''
    const v = typeof rec.value === 'string' ? rec.value.trim().slice(0, 500) : ''
    if (k && v) return { key: k, value: v }
    return null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const sepIdx = trimmed.search(/[=:]/)
    if (sepIdx > 0 && sepIdx < trimmed.length - 1) {
      const k = trimmed.slice(0, sepIdx).trim().slice(0, 80)
      const v = trimmed.slice(sepIdx + 1).trim().slice(0, 500)
      if (k && v) return { key: k, value: v }
    }
    return { key: 'context', value: trimmed.slice(0, 500) }
  }
  return null
}

/**
 * Sanitizes model-supplied tool arguments before forwarding to `/api/v1/knowledge/proxy/{memory,skill}`
 * so free-text values in enum/structured fields never trip strict server Zod validation.
 */
export function sanitizeArgsForServerProxy(
  tool: string,
  rawArgs: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawArgs }

  // 1. `source`: strict enum ['autonomous', 'pre_compact', 'explicit'].
  // If a model passes free-text rationale in `source`, move it to `reason` (when supported & empty) and omit `source`.
  if ('source' in out) {
    if (typeof out.source === 'string') {
      const trimmed = out.source.trim()
      const lower = trimmed.toLowerCase()
      if (VALID_SOURCES.has(lower)) {
        out.source = lower
      } else {
        const supportsReason =
          tool !== 'save_memory' &&
          tool !== 'search_memory' &&
          tool !== 'list_memory_summaries' &&
          tool !== 'get_memories' &&
          tool !== 'search_skill' &&
          tool !== 'read_skill'
        if (supportsReason && trimmed && (typeof out.reason !== 'string' || !out.reason.trim())) {
          out.reason = trimmed.slice(0, 1000)
        }
        delete out.source
      }
    } else {
      delete out.source
    }
  }

  // 2. `conditions`: strict Array<{ key: string, value: string }> (coerce string items like "k=v" -> { key, value })
  if ('conditions' in out) {
    if (Array.isArray(out.conditions)) {
      const normalized = out.conditions
        .map(coerceConditionEntry)
        .filter((c): c is { key: string; value: string } => Boolean(c))
        .slice(0, 24)
      if (normalized.length > 0) out.conditions = normalized
      else delete out.conditions
    } else {
      delete out.conditions
    }
  }

  // 3. `category`: strict MemoryCategorySchema enum (drop invalid free-text strings)
  if ('category' in out) {
    if (typeof out.category === 'string') {
      const lower = out.category.trim().toLowerCase()
      if (VALID_CATEGORIES.has(lower)) out.category = lower
      else delete out.category
    } else {
      delete out.category
    }
  }

  // 4. `enforcementMode`: strict ['optional', 'mandatory'] (map legacy 'recommended' -> 'optional')
  if ('enforcementMode' in out) {
    if (typeof out.enforcementMode === 'string') {
      const lower = out.enforcementMode.trim().toLowerCase()
      if (lower === 'recommended') out.enforcementMode = 'optional'
      else if (VALID_ENFORCEMENT_MODES.has(lower)) out.enforcementMode = lower
      else delete out.enforcementMode
    } else {
      delete out.enforcementMode
    }
  }

  // Coerce convenience `project` alias into `projectId` for memory search/list/save calls
  if (
    (tool === 'save_memory' || tool === 'search_memory' || tool === 'list_memory_summaries') &&
    'project' in out
  ) {
    if (typeof out.project === 'string' && out.project.trim() && (typeof out.projectId !== 'string' || !out.projectId.trim())) {
      out.projectId = out.project.trim().slice(0, 200)
    }
    delete out.project
  }

  // Collapse whitespace and cap `summary` at 200 chars (matching server Zod `.max(200)`)
  // WITHOUT pre-truncating to 15 chars, so server L0/L1 secret & PII sanitization scans the full text first.
  if ((tool === 'save_memory' || tool === 'update_memory') && 'summary' in out) {
    if (typeof out.summary === 'string') {
      const collapsed = out.summary.replace(/\s+/g, ' ').trim()
      if (collapsed) out.summary = collapsed.slice(0, 200)
      else delete out.summary
    } else {
      delete out.summary
    }
  }

  // Normalize list_memory_summaries arguments (`tags`, `matchMode`, `limit`)
  if (tool === 'list_memory_summaries') {
    if ('tags' in out) {
      const rawTags = typeof out.tags === 'string' ? [out.tags] : Array.isArray(out.tags) ? out.tags : []
      const cleaned = Array.from(
        new Set(
          rawTags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim().slice(0, 80))
            .filter(Boolean)
        )
      ).slice(0, 50)
      if (cleaned.length > 0) out.tags = cleaned
      else delete out.tags
    }
    if ('matchMode' in out) {
      if (typeof out.matchMode === 'string') {
        const lower = out.matchMode.trim().toLowerCase()
        if (lower === 'any' || lower === 'all') out.matchMode = lower
        else delete out.matchMode
      } else {
        delete out.matchMode
      }
    }
    if ('limit' in out) {
      if (typeof out.limit === 'number' && Number.isFinite(out.limit)) {
        out.limit = Math.max(1, Math.min(MEMORY_SUMMARIES_MAX_LIMIT, Math.floor(out.limit)))
      } else {
        delete out.limit
      }
    }
  }

  // Normalize get_memories arguments (`id` / `ids` -> deduped `ids[]`, capped at MEMORY_GET_BATCH_MAX)
  if (tool === 'get_memories') {
    const collected: string[] = []
    const seen = new Set<string>()
    const addId = (val: unknown): void => {
      if (typeof val !== 'string') return
      const cleaned = val.trim()
      if (!cleaned || seen.has(cleaned) || collected.length >= MEMORY_GET_BATCH_MAX) return
      seen.add(cleaned)
      collected.push(cleaned)
    }
    if (Array.isArray(out.ids)) {
      for (const item of out.ids) addId(item)
    }
    addId(out.id)
    delete out.id
    if (collected.length > 0) out.ids = collected
    else delete out.ids
  }

  // Strip router-only `scope` from update/read/get proxy payloads
  if (
    tool === 'update_memory' ||
    tool === 'get_memories' ||
    tool === 'update_skill' ||
    tool === 'read_skill'
  ) {
    delete out.scope
  }

  return out
}

function sha256Buffer(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest()
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {}
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed || undefined
}

function requireString(args: Record<string, unknown>, key: string): string {
  const val = optionalString(args, key)
  if (!val) throw new Error(`Missing required string argument: ${key}`)
  return val
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key]
  if (!Array.isArray(val)) return undefined
  const out = val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
  return out.length > 0 ? out : undefined
}

function deriveServerOrigin(mcpUrl: string): string {
  const trimmed = mcpUrl.trim().replace(/\/+$/, '')
  return trimmed.replace(/\/mcp(?:\/(?:memory|skill|board|knowledge))?$/i, '')
}

function buildMemoryMcpInstructions(mode: LocalKnowledgeSessionMode): string {
  if (mode === 'personal_only') {
    return 'Local-only personal memory on this device (scope="personal", never uploaded). Prefer progressive recall from the Turn-1 Knowledge Network: list_memory_summaries({ scope: "personal", tags: [...] }) (1+ required tags; no full-scope dumps) -> one batched get_memories({ ids: [...] }) call; use search_memory as fallback. Save useful preferences, output style, shortcuts, or user-requested notes proactively with a concise summary (<= 15 chars) and 1+ tags; skip throwaway Q&A, one-off debug logs/IDs, and secrets.'
  }
  const recallNote =
    mode === 'enterprise_direct'
      ? 'Prefer progressive recall from the Turn-1 Knowledge Network: list_memory_summaries({ scope, tags: [...] }) (1+ required tags; no full-scope dumps) -> one batched get_memories({ ids: [...] }) call (p... local and m... shared IDs can be batched together without scope); use search_memory as fallback for fuzzy, cross-scope, or untagged lookup.'
      : 'Prefer progressive recall from the Turn-1 Knowledge Network: list_memory_summaries({ scope, tags: [...] }) (1+ required tags; no full-scope dumps) -> one batched get_memories({ ids: [...] }) call; use search_memory as fallback for fuzzy, cross-scope, or untagged lookup.'
  const scopeNote =
    mode === 'enterprise_direct'
      ? 'Shared memory (project/department/company) is for durable, cross-task knowledge useful to other teammates weeks later — save proactively with a concise summary (<= 15 chars) and 1+ tags when it clears that bar, and use scope="personal" for local preferences, shortcuts, or user-requested notes.'
      : 'Shared team memory (project/department/company) is for durable, cross-task knowledge useful to other teammates weeks later — save proactively with a concise summary (<= 15 chars) and 1+ tags when it clears that bar.'
  return `${recallNote} ${scopeNote} Skip single-component/CSS/DOM tweaks, unmerged local previews/WIP (仅本地验证/本地预览), routine debug traces, secrets, and PII.`
}

function buildMemoryTools(mode: LocalKnowledgeSessionMode): ToolDefinition[] {
  const allowPersonal = mode !== 'enterprise_shared_only'
  const isPersonalOnly = mode === 'personal_only'
  const scopeEnum = allowPersonal
    ? ['personal', 'project', 'department', 'company']
    : ['project', 'department', 'company']
  const progressiveScopeEnum = isPersonalOnly ? ['personal'] : scopeEnum
  const scopeFilterDesc = isPersonalOnly
    ? 'personal (local-only on this device).'
    : allowPersonal
      ? 'personal (local-only on this device) or shared team scope: project | department | company.'
      : 'Shared team scope: project | department | company.'
  const scopeSaveDesc = isPersonalOnly
    ? 'Use "personal" (stored locally on this device).'
    : allowPersonal
      ? 'personal (local-only on this device) or shared team scope: project | department | company (do not route local/WIP code tweaks to project).'
      : 'Shared team scope: project | department | company (durable cross-task facts; avoid local/WIP code tweaks).'

  return [
    {
      name: 'list_memory_summaries',
      description: isPersonalOnly
        ? 'Primary recall step 1: list up to 100 concise memory summaries (<= 15 chars) and IDs for scope="personal" filtered by 1+ required tags picked from the Turn-1 Knowledge Network (full-scope listing without tags is disabled). Follow up with a single batched get_memories({ ids }) call for all relevant entries.'
        : allowPersonal
          ? 'Primary recall step 1: list up to 100 concise memory summaries (<= 15 chars) and IDs for a scope (personal/project/department/company) filtered by 1+ required tags picked from the Turn-1 Knowledge Network (full-scope listing without tags is disabled). Follow up with a single batched get_memories({ ids }) call for all relevant entries.'
          : 'Primary recall step 1: list up to 100 concise memory summaries (<= 15 chars) and IDs for a shared scope (project/department/company) filtered by 1+ required tags picked from the Turn-1 Knowledge Network (full-scope listing without tags is disabled). Follow up with a single batched get_memories({ ids }) call for all relevant entries.',
      inputSchema: {
        type: 'object',
        required: ['scope', 'tags'],
        properties: {
          scope: {
            type: 'string',
            enum: progressiveScopeEnum,
            description: `Target memory scope: ${scopeFilterDesc}`
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
            description:
              'Required 1-50 tag names picked from the Turn-1 Knowledge Network (at least 1 tag is required; full-scope dumps without tags are disabled).'
          },
          matchMode: {
            type: 'string',
            enum: ['any', 'all'],
            description:
              'Tag matching mode: "any" (default, ranked by matched tag count DESC then updatedAt DESC) or "all".'
          },
          projectId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Optional project ID or project name filter for scope="project".'
          },
          departmentId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Optional department ID filter.'
          },
          includeStale: { type: 'boolean', description: 'Include stale/expired memories.' },
          limit: {
            type: 'number',
            maximum: MEMORY_SUMMARIES_MAX_LIMIT,
            description: `Max summaries to return (default ${MEMORY_SUMMARIES_MAX_LIMIT}, hard cap ${MEMORY_SUMMARIES_MAX_LIMIT}).`
          }
        }
      }
    },
    {
      name: 'get_memories',
      description: isPersonalOnly
        ? 'Primary recall step 2: batch-fetch full details (content, version, tags) for 1-20 local memory IDs in ONE call (selected from list_memory_summaries or search_memory).'
        : allowPersonal
          ? 'Primary recall step 2: batch-fetch full details (content, version, conditions, conflictNote) for 1-20 memory IDs in ONE call (batch all needed IDs together — p... local and m... shared IDs route automatically without specifying scope).'
          : 'Primary recall step 2: batch-fetch full details (content, version, conditions, conflictNote) for 1-20 shared memory IDs in ONE call (selected from list_memory_summaries or search_memory).',
      inputSchema: {
        type: 'object',
        required: ['ids'],
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: MEMORY_GET_BATCH_MAX,
            description: isPersonalOnly
              ? `Required 1-${MEMORY_GET_BATCH_MAX} local memory IDs to fetch together in one batch call.`
              : allowPersonal
                ? `Required 1-${MEMORY_GET_BATCH_MAX} memory IDs to fetch together in one batch call (can mix p... and m... IDs without passing scope).`
                : `Required 1-${MEMORY_GET_BATCH_MAX} shared memory IDs to fetch together in one batch call.`
          },
          scope: {
            type: 'string',
            enum: progressiveScopeEnum,
            description: `Optional scope hint (usually unnecessary; IDs route automatically): ${scopeFilterDesc}`
          }
        }
      }
    },
    {
      name: 'search_memory',
      description: isPersonalOnly
        ? 'Fallback full-text search across local personal notes and preferences on this device (when tags are unclear or checking duplicates before save_memory). Example: {queries:["output format"]}.'
        : allowPersonal
          ? 'Fallback full-text/cross-scope search across local personal notes and shared team memories (when tags are unclear, untagged, or checking duplicates before save_memory). Example: {queries:["refund policy"]}.'
          : 'Fallback full-text/cross-scope search across shared team memories (when tags are unclear, untagged, or checking duplicates before save_memory). Example: {queries:["refund policy"]}.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Single search query.' },
          queries: { type: 'array', items: { type: 'string' }, description: '1-5 search queries.' },
          scope: { type: 'string', enum: scopeEnum, description: `Optional filter: ${scopeFilterDesc}` },
          projectId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Optional project ID or project name filter for scope="project".'
          },
          departmentId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Optional department ID filter.'
          },
          includeStale: { type: 'boolean', description: 'Include stale/expired memories.' },
          limit: { type: 'number', maximum: KNOWLEDGE_SEARCH_MAX_LIMIT, description: 'Max results (default 10).' }
        }
      }
    },
    {
      name: 'save_memory',
      description: isPersonalOnly
        ? 'Save a personal note locally on this device (scope="personal", never uploaded; search_memory first). Include a concise summary (<= 15 chars) and tags. Save preferences, output style, shortcuts, or user-requested notes proactively; skip throwaway Q&A, one-off debug logs/IDs, and secrets.'
        : allowPersonal
          ? 'Save durable, cross-task knowledge useful to other teammates weeks later (check existing memories first to avoid duplicates). Include a concise summary (<= 15 chars) and tags for progressive recall. For shared scopes (project/department/company), save proactively: business rules/metric口径, code/service/DB-table maps & contracts, env/build/deploy/auth conventions, confirmed decisions, and stable codebase/toolchain/API traps; use scope="personal" for local preferences, shortcuts, or user-requested notes. Skip for shared memory: single-file/component bugfixes, CSS/DOM/timer tweaks, unmerged/local-preview/WIP findings (仅本地验证/本地预览), session logs, generic library docs, secrets, and PII.'
          : 'Save durable, cross-task shared team knowledge useful to other teammates weeks later (check existing memories first to avoid duplicates). Include a concise summary (<= 15 chars) and tags for progressive recall. Save proactively: business rules/metric口径, code/service/DB-table maps & contracts, env/build/deploy/auth conventions, confirmed decisions, and stable codebase/toolchain/API traps. Skip single-file/component bugfixes, CSS/DOM/timer tweaks, unmerged/local-preview/WIP findings (仅本地验证/本地预览), session logs, generic library docs, secrets, and PII.',
      inputSchema: {
        type: 'object',
        required: ['title', 'content'],
        properties: {
          title: { type: 'string', description: 'Concise title (<= 200 chars).' },
          summary: {
            type: 'string',
            maxLength: 200,
            description:
              'Concise 15-char-max summary (15字以内) for progressive summary listing; defaults to truncated title if omitted.'
          },
          content: {
            type: 'string',
            description: isPersonalOnly
              ? 'Self-contained personal preference, shortcut, or note.'
              : allowPersonal
                ? 'Self-contained rule, code/data map, convention, decision, trap, or preference.'
                : 'Self-contained rule, code/data map, contract, convention, decision, or stable trap.'
          },
          scope: { type: 'string', enum: scopeEnum, description: scopeSaveDesc },
          projectId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Target project ID or exact project name for scope="project" (auto-bound in a single Git repo; required across multiple repos).'
          },
          departmentId: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Department ID (when user belongs to multiple departments).'
          },
          domains: {
            type: 'array',
            items: { type: 'string' },
            description: isPersonalOnly
              ? 'Optional local topic labels.'
              : 'Concise domain labels (e.g. "billing", "auth", "deploy").'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Always provide 1+ concise tags so this memory stays discoverable in the Turn-1 Knowledge Network.'
          },
          conditions: {
            type: 'array',
            description: isPersonalOnly
              ? 'Optional applicability constraints ({key, value}).'
              : 'Optional applicability constraints ({key, value}, e.g. {key:"env", value:"prod"}).',
            items: {
              type: 'object',
              required: ['key', 'value'],
              properties: { key: { type: 'string' }, value: { type: 'string' } }
            }
          },
          validUntil: {
            type: 'string',
            description: isPersonalOnly
              ? 'Optional ISO-8601 expiry timestamp.'
              : 'Optional ISO-8601 expiry timestamp for time-bound rules/campaigns.'
          },
          category: {
            type: 'string',
            enum: [...MemoryCategorySchema.options],
            description: isPersonalOnly
              ? 'Optional note category.'
              : 'Knowledge category ("pitfall" = stable codebase/toolchain/API trap rather than single-component fix).'
          },
          factKind: {
            type: 'string',
            enum: ['rule', 'implementation', 'observation', 'experience'],
            description: isPersonalOnly
              ? 'Optional note kind.'
              : 'Fact kind: rule (policy/constraint), implementation (code/table/contract map), observation (stable system behavior), or experience (reusable cross-task lesson).'
          },
          source: {
            type: 'string',
            enum: ['autonomous', 'pre_compact', 'explicit'],
            description: isPersonalOnly
              ? 'Trigger origin: explicit (user asked), autonomous (normal turn), or pre_compact (compaction extraction of unsaved local notes).'
              : 'Trigger origin: explicit (user asked/confirmed), autonomous (normal turn), or pre_compact (compaction extraction of unsaved durable team facts).'
          }
        }
      }
    },
    {
      name: 'update_memory',
      description: isPersonalOnly
        ? 'Update an existing local personal memory by id: action="patch" (oldText->newText), "replace", or "mark_stale".'
        : allowPersonal
          ? 'Update an existing memory by id: action="patch" (oldText->newText), "replace", "flag_conflict", or "mark_stale". Pass expectedVersion from get_memories or search_memory for shared memories; keep shared updates durable and team-reusable.'
          : 'Update an existing shared memory by id: action="patch" (oldText->newText), "replace", "flag_conflict", or "mark_stale". Pass expectedVersion from get_memories or search_memory; keep updates durable and team-reusable.',
      inputSchema: {
        type: 'object',
        required: ['id', 'action'],
        properties: {
          id: { type: 'string', description: 'Target memory ID.' },
          expectedVersion: {
            type: 'number',
            description: isPersonalOnly
              ? 'Optional version from get_memories or search_memory.'
              : 'Current version from get_memories or search_memory (required for shared team memories).'
          },
          action: {
            type: 'string',
            enum: ['patch', 'replace', 'flag_conflict', 'mark_stale'],
            description: isPersonalOnly
              ? 'Update operation: patch, replace, or mark_stale (outdated local note).'
              : 'Update operation: patch, replace, flag_conflict (genuine contradiction), or mark_stale (outdated fact).'
          },
          scope: { type: 'string', enum: scopeEnum, description: scopeFilterDesc },
          oldText: { type: 'string', description: 'Exact text snippet to replace for action="patch".' },
          newText: { type: 'string', description: 'Replacement text for action="patch".' },
          content: { type: 'string', description: 'Full replacement body for action="replace".' },
          title: { type: 'string', description: 'Optional updated concise title.' },
          summary: {
            type: 'string',
            maxLength: 200,
            description: 'Optional updated concise summary (<= 15 chars / 15字以内).'
          },
          claim: {
            type: 'string',
            description: isPersonalOnly
              ? 'Unused in personal-only mode.'
              : 'Conflicting claim summary for action="flag_conflict".'
          },
          reason: {
            type: 'string',
            description: isPersonalOnly
              ? 'Brief reason for the update or staleness.'
              : 'Brief reason for the update, conflict, or staleness.'
          },
          domains: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          conditions: {
            type: 'array',
            items: {
              type: 'object',
              required: ['key', 'value'],
              properties: { key: { type: 'string' }, value: { type: 'string' } }
            }
          },
          validUntil: { type: 'string', description: 'Optional ISO-8601 expiry timestamp.' },
          source: { type: 'string', enum: ['autonomous', 'pre_compact', 'explicit'], description: 'Trigger origin: explicit, autonomous, or pre_compact.' }
        }
      }
    }
  ]
}

function buildSkillTools(allowPersonal: boolean): ToolDefinition[] {
  const scopeEnum = allowPersonal ? ['personal', 'department', 'company'] : ['department', 'company']
  const scopeDesc = allowPersonal
    ? 'personal (local-only on this device, never uploaded) or shared team scope: department | company.'
    : 'Shared team scope: department | company.'

  return [
    {
      name: 'search_skill',
      description: allowPersonal
        ? 'Search local personal skills and shared team skills. Example: {queries:["release checklist"]}.'
        : 'Search shared team skills. Example: {queries:["release checklist"]}.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          queries: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: scopeEnum },
          departmentId: { type: 'string' },
          limit: { type: 'number', maximum: KNOWLEDGE_SEARCH_MAX_LIMIT }
        }
      }
    },
    {
      name: 'read_skill',
      description: 'Read full SKILL.md content & version by slug or id. Example: {slug:"release-checklist"}.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          id: { type: 'string' },
          scope: { type: 'string', enum: scopeEnum }
        }
      }
    },
    {
      name: 'save_skill',
      description: allowPersonal
        ? 'Create a reusable multi-step SOP/checklist/runbook skill. Minimal call: {name, description, content, scope?}.'
        : 'Create a reusable shared team SOP/checklist/runbook skill. Minimal call: {name, description, content, scope?}.',
      inputSchema: {
        type: 'object',
        required: ['name', 'description', 'content'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          content: { type: 'string' },
          slug: { type: 'string' },
          scope: { type: 'string', enum: scopeEnum, description: scopeDesc },
          departmentId: { type: 'string' },
          domains: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          actions: { type: 'array', items: { type: 'string' } },
          enforcementMode: { type: 'string', enum: ['optional', 'mandatory'] },
          targetAgents: { type: 'array', items: { type: 'string', enum: ['codex', 'antigravity'] } },
          reason: { type: 'string' },
          source: { type: 'string', enum: ['autonomous', 'pre_compact', 'explicit'] }
        }
      }
    },
    {
      name: 'update_skill',
      description:
        'Update an existing skill by slug/id: action="patch" (oldText->newText), "edit" (replace content), or "mark_deprecated".',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          slug: { type: 'string' },
          id: { type: 'string' },
          expectedVersion: { type: 'number' },
          action: { type: 'string', enum: ['patch', 'edit', 'mark_deprecated'] },
          scope: { type: 'string', enum: scopeEnum },
          oldText: { type: 'string' },
          newText: { type: 'string' },
          content: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          reason: { type: 'string' },
          domains: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          actions: { type: 'array', items: { type: 'string' } },
          source: { type: 'string', enum: ['autonomous', 'pre_compact', 'explicit'] }
        }
      }
    }
  ]
}

function collectQueries(args: Record<string, unknown>): string[] {
  const out: string[] = []
  const single = optionalString(args, 'query')
  if (single) out.push(single)
  for (const q of optionalStringArray(args, 'queries') ?? []) {
    if (!out.some((existing) => existing.toLowerCase() === q.toLowerCase())) {
      out.push(q)
    }
  }
  return out
}

function scoreLocalTextMatch(haystack: string, queries: string[]): number {
  if (queries.length === 0) return 1
  const lower = haystack.toLowerCase()
  let score = 0
  for (const q of queries) {
    const qLower = q.toLowerCase()
    if (lower.includes(qLower)) {
      score += 3
      continue
    }
    const tokens = qLower.split(/[\s,，。、/|_-]+/).filter((t) => t.length >= 2)
    let matched = 0
    for (const tok of tokens) {
      if (lower.includes(tok)) matched += 1
    }
    if (matched > 0) score += matched / Math.max(1, tokens.length)
  }
  return score
}

/**
 * Minimum normalized relevance score `[0, 1]` required for local personal memory and
 * offline enterprise cache search hits. Filters out incidental single-token / single-bigram
 * overlaps while preserving legitimate English, Chinese, and mixed queries.
 */
export const MIN_LOCAL_MEMORY_SCORE = 0.38

const LOCAL_MEMORY_EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'should', 'may', 'might',
  'what', 'when', 'where', 'who', 'why', 'how', 'which',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'about', 'into', 'as',
  'and', 'or', 'not', 'no', 'if', 'then', 'that', 'this', 'these', 'those', 'it', 'its',
  'my', 'our', 'your', 'we', 'you', 'me', 'us', 'please'
])

const LOCAL_MEMORY_CJK_FILLER_RE =
  /(?:是多少|是什么|什么是|做什么|有什么|有哪些|有没有|能不能|怎么样|怎么算|怎么办|怎么做|为什么|请问|什么|如何|怎么|哪些|多少|一下|关于|是否|[的了呢吗啊吧])/g

const LOCAL_MEMORY_CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const LOCAL_MEMORY_HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const LOCAL_MEMORY_LATIN_RE = /[a-z0-9]+/g
const LOCAL_MEMORY_SHORT_LATIN_RE = /^[a-z0-9]{1,3}$/

export interface LocalMemorySearchFields {
  title: string
  content: string
  tags?: string[]
  labels?: string[]
}

interface LocalMemoryQueryFeature {
  term: string
  weight: number
  shortLatin: boolean
}

function normalizeLocalSearchText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesNormalizedText(text: string, term: string, shortLatin: boolean): boolean {
  if (!text || !term) return false
  if (shortLatin) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`)
    return re.test(text)
  }
  return text.includes(term)
}

function extractCjkBigrams(text: string): string[] {
  const seen = new Set<string>()
  const runs = text.match(LOCAL_MEMORY_CJK_RUN_RE) ?? []
  for (const run of runs) {
    if (run.length < 2) continue
    for (let i = 0; i < run.length - 1; i += 1) {
      seen.add(run.slice(i, i + 2))
    }
  }
  return Array.from(seen)
}

function isPureEnStopwordQuery(qNorm: string): boolean {
  if (LOCAL_MEMORY_HAS_CJK_RE.test(qNorm)) return false
  const tokens = qNorm.match(LOCAL_MEMORY_LATIN_RE) ?? []
  return tokens.length > 0 && tokens.every((t) => LOCAL_MEMORY_EN_STOPWORDS.has(t))
}

function extractMemoryQueryFeatures(qNorm: string): LocalMemoryQueryFeature[] {
  const features: LocalMemoryQueryFeature[] = []

  const rawLatin = Array.from(new Set(qNorm.match(LOCAL_MEMORY_LATIN_RE) ?? [])).filter((t) => t.length >= 2)
  const nonStopLatin = rawLatin.filter((t) => !LOCAL_MEMORY_EN_STOPWORDS.has(t))

  const cjkStripped = qNorm.replace(LOCAL_MEMORY_CJK_FILLER_RE, ' ')
  let cjkBigrams = extractCjkBigrams(cjkStripped)

  if (nonStopLatin.length === 0 && rawLatin.length === 0 && cjkBigrams.length === 0) {
    cjkBigrams = extractCjkBigrams(qNorm)
  }

  for (const tok of nonStopLatin) {
    features.push({
      term: tok,
      weight: 1.5,
      shortLatin: LOCAL_MEMORY_SHORT_LATIN_RE.test(tok)
    })
  }
  for (const bg of cjkBigrams) {
    features.push({
      term: bg,
      weight: 1.0,
      shortLatin: false
    })
  }

  return features
}

function scoreSingleLocalMemoryQuery(doc: LocalMemorySearchFields, rawQuery: string): number {
  const qNorm = normalizeLocalSearchText(rawQuery)
  if (!qNorm) return 0

  const titleNorm = normalizeLocalSearchText(doc.title)
  const contentNorm = normalizeLocalSearchText(doc.content)
  const metaNorm = [
    ...(doc.tags ?? []),
    ...(doc.labels ?? [])
  ]
    .map(normalizeLocalSearchText)
    .filter(Boolean)

  if (titleNorm === qNorm || metaNorm.includes(qNorm)) return 1
  if (qNorm.length === 1 || isPureEnStopwordQuery(qNorm)) return 0

  const qShortLatin = LOCAL_MEMORY_SHORT_LATIN_RE.test(qNorm)
  if (matchesNormalizedText(titleNorm, qNorm, qShortLatin)) return 0.95
  if (metaNorm.some((m) => matchesNormalizedText(m, qNorm, qShortLatin))) return 0.88
  if (matchesNormalizedText(contentNorm, qNorm, qShortLatin)) return 0.8

  const features = extractMemoryQueryFeatures(qNorm)
  if (features.length === 0) return 0

  let totalWeight = 0
  let matchedWeight = 0
  for (const f of features) {
    totalWeight += f.weight
    if (matchesNormalizedText(titleNorm, f.term, f.shortLatin)) {
      matchedWeight += f.weight
    } else if (metaNorm.some((m) => matchesNormalizedText(m, f.term, f.shortLatin))) {
      matchedWeight += f.weight * 0.95
    } else if (matchesNormalizedText(contentNorm, f.term, f.shortLatin)) {
      matchedWeight += f.weight * 0.72
    }
  }

  if (totalWeight <= 0 || matchedWeight <= 0) return 0
  return Math.min(0.92, matchedWeight / totalWeight)
}

/**
 * Deterministic normalized `[0, 1]` relevance scorer for local personal memories
 * and offline enterprise cache entries. Evaluates exact phrase/title/label matches
 * plus CJK bigram & Latin token coverage across queries (taking the best query score).
 */
export function scoreLocalMemoryMatch(doc: LocalMemorySearchFields, queries: string[]): number {
  if (queries.length === 0) return 0
  let best = 0
  for (const q of queries) {
    const score = scoreSingleLocalMemoryQuery(doc, q)
    if (score > best) best = score
  }
  return best
}

function slimSearchMemoryItem(
  raw: Record<string, unknown>,
  options?: { scope?: string; offlineCached?: boolean }
): Record<string, unknown> {
  const scope =
    typeof raw.scope === 'string' && raw.scope.trim()
      ? raw.scope.trim()
      : (options?.scope ?? 'company')
  const item: Record<string, unknown> = {
    id: typeof raw.id === 'string' ? raw.id : '',
    version: typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1,
    scope,
    title: typeof raw.title === 'string' ? raw.title : '',
    content:
      typeof raw.content === 'string'
        ? raw.content
        : typeof raw.summary === 'string'
          ? raw.summary
          : ''
  }

  if (typeof raw.projectId === 'string' && raw.projectId.trim()) {
    item.projectId = raw.projectId.trim()
  }
  if (typeof raw.projectName === 'string' && raw.projectName.trim()) {
    item.projectName = raw.projectName.trim()
  }
  if (typeof raw.status === 'string' && raw.status.trim() && raw.status.trim() !== 'active') {
    item.status = raw.status.trim()
  }
  if (raw.conflictNote !== null && raw.conflictNote !== undefined && raw.conflictNote !== '') {
    item.conflictNote = raw.conflictNote
  }
  if (Array.isArray(raw.conditions) && raw.conditions.length > 0) {
    item.conditions = raw.conditions
  }
  if (typeof raw.validUntil === 'string' && raw.validUntil.trim()) {
    item.validUntil = raw.validUntil.trim()
  }
  if (raw.locked === true) {
    item.locked = true
  }
  if (options?.offlineCached === true) {
    item.offlineCached = true
  }

  return item
}

/**
 * Desktop localhost MCP router for Option A:
 * - `/mcp/memory` (`tboat-memory`): `search_memory`, `save_memory`, `update_memory`
 * - `/mcp/skill`  (`tboat-skill`):  `search_skill`, `read_skill`, `save_skill`, `update_skill`
 *
 * Guarantees:
 * - `scope === 'personal'` (or Personal Space sessions) NEVER leaves this device (0 HTTP calls / 0 bytes uploaded).
 * - Enterprise shared scopes forward via `POST /api/v1/knowledge/proxy/{memory,skill}` using live work-session Bearer auth.
 * - Group chats / Requirement Bot (`allowPersonal: false`) NEVER read or write `PersonalKnowledgeStore`.
 * - Stable local Bearer tokens prevent CLI warm-process respawns and AGY `mcp_config.json` mid-session mutation.
 */
export class LocalKnowledgeMcpRouter {
  private readonly personalStore: PersonalKnowledgeStore
  private readonly resolveEnterpriseMcpEnv?: LocalKnowledgeMcpRouterOptions['resolveEnterpriseMcpEnv']
  private readonly getOfflineMemoryEntries?: LocalKnowledgeMcpRouterOptions['getOfflineMemoryEntries']
  private readonly getSessionOfflineScope?: LocalKnowledgeMcpRouterOptions['getSessionOfflineScope']
  private readonly resolveProjectSelector?: LocalKnowledgeMcpRouterOptions['resolveProjectSelector']
  private readonly serverVersion: string
  private readonly onServerOutage?: (reason: string) => void
  private readonly fetchFn: typeof fetch

  private readonly sessionTokens = new Map<string, string>()
  private readonly bindingsByToken = new Map<string, TokenBinding>()
  private readonly preCompactFrozenSessions = new Map<string, number>()

  private server: http.Server | null = null
  private connectionInfo: LocalKnowledgeMcpConnectionInfo | null = null

  constructor(options: LocalKnowledgeMcpRouterOptions) {
    this.personalStore = options.personalStore
    this.resolveEnterpriseMcpEnv = options.resolveEnterpriseMcpEnv
    this.getOfflineMemoryEntries = options.getOfflineMemoryEntries
    this.getSessionOfflineScope = options.getSessionOfflineScope
    this.resolveProjectSelector = options.resolveProjectSelector
    this.serverVersion = options.serverVersion ?? '1.0.0'
    this.onServerOutage = options.onServerOutage
    this.fetchFn = options.fetchFn ?? fetch
  }

  public getConnectionInfo(): LocalKnowledgeMcpConnectionInfo | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null
  }

  public async start(): Promise<LocalKnowledgeMcpConnectionInfo> {
    if (this.connectionInfo) return { ...this.connectionInfo }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })

    const addr = server.address() as AddressInfo | null
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('Failed to bind LocalKnowledgeMcpRouter to 127.0.0.1.')
    }

    const baseUrl = `http://127.0.0.1:${addr.port}`
    this.server = server
    this.connectionInfo = {
      baseUrl,
      memoryMcpUrl: `${baseUrl}/mcp/memory`,
      skillMcpUrl: `${baseUrl}/mcp/skill`
    }
    return { ...this.connectionInfo }
  }

  public async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.connectionInfo = null
    if (!server) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 2000)
      timer.unref?.()
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
    })
  }

  public issueSessionConfig(input: {
    sessionId: string
    mode: LocalKnowledgeSessionMode
    spaceKey: string
  }): LocalKnowledgeMcpConfig | null {
    if (!this.connectionInfo) return null
    const sessionKey = `${input.sessionId}::${input.mode}::${input.spaceKey}`
    let token = this.sessionTokens.get(sessionKey)
    if (!token) {
      token = randomBytes(32).toString('hex')
      this.sessionTokens.set(sessionKey, token)
      this.bindingsByToken.set(token, {
        mode: input.mode,
        allowPersonal: input.mode !== 'enterprise_shared_only',
        spaceKey: input.spaceKey,
        sessionId: input.sessionId,
        tokenDigest: sha256Buffer(token)
      })
    }
    return {
      baseUrl: this.connectionInfo.baseUrl,
      memoryMcpUrl: this.connectionInfo.memoryMcpUrl,
      skillMcpUrl: this.connectionInfo.skillMcpUrl,
      token,
      allowPersonal: input.mode !== 'enterprise_shared_only',
      mode: input.mode
    }
  }

  /**
   * Router-side hard guard for pre-compact extraction: while active for `sessionId` (or whenever
   * a tool call passes `source === 'pre_compact'`), `mark_stale`, `mark_deprecated`, `remove`,
   * and `delete` are unconditionally rejected before touching `PersonalKnowledgeStore` or server.
   */
  public async withPreCompactFreeze<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.preCompactFrozenSessions.get(sessionId) ?? 0
    this.preCompactFrozenSessions.set(sessionId, prev + 1)
    try {
      return await fn()
    } finally {
      const next = (this.preCompactFrozenSessions.get(sessionId) ?? 1) - 1
      if (next <= 0) this.preCompactFrozenSessions.delete(sessionId)
      else this.preCompactFrozenSessions.set(sessionId, next)
    }
  }

  private isPreCompactGuarded(binding: TokenBinding, args: Record<string, unknown>): boolean {
    const source = optionalString(args, 'source')?.toLowerCase()
    if (source === 'pre_compact') return true
    return (this.preCompactFrozenSessions.get(binding.sessionId) ?? 0) > 0
  }

  private authenticate(req: IncomingMessage): TokenBinding | null {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    const presented = match?.[1]?.trim()
    if (!presented) return null
    const presentedDigest = sha256Buffer(presented)
    for (const binding of this.bindingsByToken.values()) {
      if (
        binding.tokenDigest.length === presentedDigest.length &&
        timingSafeEqual(binding.tokenDigest, presentedDigest)
      ) {
        return binding
      }
    }
    return null
  }

  private writeJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body)
    })
    res.end(body)
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    return await new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      let tooLarge = false
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          tooLarge = true
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (tooLarge) {
          reject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }))
          return
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (!raw) {
          resolve({})
          return
        }
        try {
          resolve(JSON.parse(raw))
        } catch {
          reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }))
        }
      })
      req.on('error', reject)
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      this.writeJson(res, 400, { ok: false, error: 'Malformed URL.' })
      return
    }

    const endpoint: 'memory' | 'skill' | null =
      pathname === '/mcp/memory' ? 'memory' : pathname === '/mcp/skill' ? 'skill' : null
    if (!endpoint) {
      this.writeJson(res, 404, { ok: false, error: `Unknown path: ${pathname}` })
      return
    }

    const binding = this.authenticate(req)
    if (!binding) {
      this.writeJson(res, 401, { ok: false, error: 'Unauthorized' })
      return
    }

    if (method === 'DELETE') {
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (method !== 'POST') {
      this.writeJson(res, 405, { ok: false, error: 'Method not allowed; use POST.' })
      return
    }

    let body: unknown
    try {
      body = await this.readJsonBody(req)
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400
      this.writeJson(res, status, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' }
      })
      return
    }

    if (Array.isArray(body)) {
      const responses: JsonRpcResponse[] = []
      for (const item of body) {
        const out = await this.processRpc(endpoint, binding, asRecord(item) as JsonRpcRequest)
        if (out) responses.push(out)
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      this.writeJson(res, 200, responses)
      return
    }

    const out = await this.processRpc(endpoint, binding, asRecord(body) as JsonRpcRequest)
    if (!out) {
      res.writeHead(202, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    this.writeJson(res, 200, out)
  }

  private async processRpc(
    endpoint: 'memory' | 'skill',
    binding: TokenBinding,
    rpc: JsonRpcRequest
  ): Promise<JsonRpcResponse | null> {
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined
    const id = hasId ? (rpc.id ?? null) : null
    const method = typeof rpc.method === 'string' ? rpc.method : ''

    if (!method) {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method.' } } : null
    }
    if (method.startsWith('notifications/')) {
      return null
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: {
            name: endpoint === 'memory' ? 'tboat-memory' : 'tboat-skill',
            version: this.serverVersion
          },
          ...(endpoint === 'memory'
            ? { instructions: buildMemoryMcpInstructions(binding.mode) }
            : {})
        }
      }
    }
    if (method === 'tools/list') {
      const tools =
        endpoint === 'memory'
          ? buildMemoryTools(binding.mode)
          : buildSkillTools(binding.allowPersonal)
      return { jsonrpc: '2.0', id, result: { tools } }
    }
    if (method === 'tools/call') {
      const params = asRecord(rpc.params)
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      const args = asRecord(params.arguments)
      try {
        const outcome =
          endpoint === 'memory'
            ? await this.executeMemoryTool(binding, toolName, args)
            : await this.executeSkillTool(binding, toolName, args)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...(outcome.isError ? { isError: true } : {}),
            content: [{ type: 'text', text: JSON.stringify(outcome.data) }]
          }
        }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err)
                })
              }
            ]
          }
        }
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }

  private async forwardToServerProxy(
    binding: TokenBinding,
    endpoint: 'memory' | 'skill',
    tool: string,
    args: Record<string, unknown>
  ): Promise<ServerProxyOutcome> {
    if (binding.mode === 'personal_only' || !this.resolveEnterpriseMcpEnv) {
      return {
        status: 'offline',
        error: 'enterprise_offline',
        message: 'Enterprise server is not configured for this session.'
      }
    }
    const sessionId = binding.sessionId
    const mcpEnv = await this.resolveEnterpriseMcpEnv({
      sessionId,
      spaceKey: binding.spaceKey,
      mode: binding.mode
    }).catch(() => null)
    if (!mcpEnv?.TBOAT_MCP_URL || !mcpEnv?.TBOAT_MCP_TOKEN) {
      return {
        status: 'offline',
        error: 'enterprise_offline',
        message:
          binding.mode === 'enterprise_shared_only'
            ? 'Enterprise work-session scope is currently unavailable.'
            : 'Enterprise server is currently offline.'
      }
    }

    const sanitizedArgs = sanitizeArgsForServerProxy(tool, args)
    if (
      endpoint === 'memory' &&
      (tool === 'save_memory' || tool === 'search_memory' || tool === 'list_memory_summaries') &&
      typeof sanitizedArgs.projectId === 'string' &&
      sanitizedArgs.projectId.trim() &&
      this.resolveProjectSelector
    ) {
      const mappedProject = await Promise.resolve(
        this.resolveProjectSelector({
          selector: sanitizedArgs.projectId.trim(),
          spaceKey: binding.spaceKey,
          mode: binding.mode
        })
      ).catch(() => null)
      if (mappedProject && mappedProject.trim()) {
        sanitizedArgs.projectId = mappedProject.trim()
      }
    }
    const origin = deriveServerOrigin(mcpEnv.TBOAT_MCP_URL)
    const proxyUrl = `${origin}/api/v1/knowledge/proxy/${endpoint}`
    try {
      const res = await this.fetchFn(proxyUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mcpEnv.TBOAT_MCP_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ tool, args: sanitizedArgs }),
        signal: AbortSignal.timeout(5_000)
      })
      const parsed = (await res.json().catch(() => null)) as
        | { isError?: boolean; data?: Record<string, unknown>; error?: string; message?: string }
        | null
      if (!res.ok) {
        if (
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          (res.status >= 520 && res.status <= 524)
        ) {
          const msg = parsed?.message ?? `Server proxy unavailable (HTTP ${res.status})`
          this.onServerOutage?.(msg)
          return {
            status: 'offline',
            error: 'server_unreachable',
            message: msg
          }
        }
        return {
          status: 'server_error',
          data: {
            ok: false,
            error: parsed?.error ?? `http_${res.status}`,
            message: parsed?.message ?? `Server proxy failed with HTTP ${res.status}`
          }
        }
      }
      if (parsed && typeof parsed.data === 'object' && parsed.data !== null) {
        return parsed.isError === true
          ? { status: 'server_error', data: parsed.data }
          : { status: 'ok', data: parsed.data }
      }
      return { status: 'ok', data: asRecord(parsed) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to reach enterprise server'
      this.onServerOutage?.(msg)
      return {
        status: 'offline',
        error: 'server_unreachable',
        message: msg
      }
    }
  }

  private toToolResult(
    outcome: ServerProxyOutcome,
    offlineMessage?: string
  ): { isError: boolean; data: Record<string, unknown> } {
    if (outcome.status === 'ok') return { isError: false, data: outcome.data }
    if (outcome.status === 'server_error') return { isError: true, data: outcome.data }
    return {
      isError: true,
      data: {
        ok: false,
        error: outcome.error,
        message: offlineMessage ?? outcome.message
      }
    }
  }

  private async searchOfflineEnterpriseCache(
    binding: TokenBinding,
    args: Record<string, unknown>,
    queries: string[],
    limit: number
  ): Promise<Array<Record<string, unknown>>> {
    // Security boundary: NEVER serve host-employee cached memories to shared-only group/bot sessions!
    if (binding.mode !== 'enterprise_direct') return []
    if (queries.length === 0) return []

    const entries = this.getOfflineMemoryEntries?.(binding.spaceKey) ?? []
    const sessionScope = await Promise.resolve(
      this.getSessionOfflineScope?.(binding.sessionId, binding.spaceKey)
    ).catch(() => null)
    const allowedProjectIds = new Set<string>()
    if (sessionScope?.projectId) allowedProjectIds.add(sessionScope.projectId)
    if (Array.isArray(sessionScope?.projectIds)) {
      for (const pid of sessionScope.projectIds) {
        if (pid) allowedProjectIds.add(pid)
      }
    }
    const projectNameById = sessionScope?.projectNameById ?? {}
    const allowedDeptIds =
      Array.isArray(sessionScope?.departmentIds) && sessionScope.departmentIds.length > 0
        ? new Set(sessionScope.departmentIds.filter(Boolean))
        : null

    const scopeFilter = optionalString(args, 'scope')?.toLowerCase()
    let rawProjectFilter = optionalString(args, 'projectId') ?? optionalString(args, 'project')
    if (rawProjectFilter && this.resolveProjectSelector) {
      const mappedFilter = await Promise.resolve(
        this.resolveProjectSelector({
          selector: rawProjectFilter,
          spaceKey: binding.spaceKey,
          mode: binding.mode
        })
      ).catch(() => null)
      if (mappedFilter && mappedFilter.trim()) {
        rawProjectFilter = mappedFilter.trim()
      }
    }
    const projectFilterLower = rawProjectFilter?.toLowerCase()
    const deptFilter = optionalString(args, 'departmentId')
    const includeStale = args.includeStale === true
    const now = Date.now()

    const matched: Array<{ score: number; updatedAt: string; item: Record<string, unknown> }> = []
    for (const e of entries) {
      if (e.scope === 'private' || e.audienceSessionId || e.sourceType === 'requirement_handoff') continue
      if (e.scope === 'project') {
        if (allowedProjectIds.size > 0 && (!e.projectId || !allowedProjectIds.has(e.projectId))) continue
        if (allowedProjectIds.size === 0 && !projectFilterLower) continue
      } else if (e.scope === 'department') {
        if (allowedDeptIds && (!e.departmentId || !allowedDeptIds.has(e.departmentId))) continue
      } else if (e.scope !== 'company') {
        continue
      }
      if (!includeStale) {
        if (e.status !== 'active' && e.status !== 'conflicted') continue
        if (e.validUntil) {
          const until = Date.parse(e.validUntil)
          if (Number.isFinite(until) && until <= now) continue
        }
      }
      if (scopeFilter && scopeFilter !== 'personal' && e.scope !== scopeFilter) continue
      if (projectFilterLower) {
        const entryProjName = e.projectId ? projectNameById[e.projectId]?.toLowerCase() : undefined
        if (
          e.scope !== 'project' ||
          (!e.projectId || (e.projectId.toLowerCase() !== projectFilterLower && entryProjName !== projectFilterLower))
        ) {
          continue
        }
      }
      if (deptFilter && e.departmentId !== deptFilter) continue
      const labels = [
        ...(e.domains ?? []),
        ...(e.aliases ?? []).flatMap((a) => [a.tag, a.alias]),
        ...(e.conditions ?? []).map((c) => c.value)
      ]
      const score = scoreLocalMemoryMatch(
        {
          title: e.title,
          content: e.summary,
          tags: e.tags,
          labels
        },
        queries
      )
      if (score < MIN_LOCAL_MEMORY_SCORE) continue
      matched.push({
        score,
        updatedAt: e.updatedAt ?? '',
        item: slimSearchMemoryItem(
          {
            id: e.id,
            version: e.version ?? 1,
            scope: e.scope,
            ...(e.projectId ? { projectId: e.projectId } : {}),
            ...(e.projectId && projectNameById[e.projectId]
              ? { projectName: projectNameById[e.projectId] }
              : {}),
            title: e.title,
            content: e.summary,
            status: e.status,
            conflictNote: e.conflictNote ?? null,
            conditions: e.conditions,
            validUntil: e.validUntil ?? null,
            locked: e.locked === true
          },
          { scope: e.scope, offlineCached: true }
        )
      })
    }
    return matched
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((m) => m.item)
  }

  private async listOfflineEnterpriseSummaries(
    binding: TokenBinding,
    args: Record<string, unknown>,
    scope: 'project' | 'department' | 'company',
    tags: string[],
    matchMode: 'any' | 'all',
    limit: number
  ): Promise<{
    total: number
    truncated: boolean
    projectName?: string
    items: Array<Record<string, unknown>>
  }> {
    if (binding.mode !== 'enterprise_direct') {
      return { total: 0, truncated: false, items: [] }
    }
    const entries = this.getOfflineMemoryEntries?.(binding.spaceKey) ?? []
    const sessionScope = await Promise.resolve(
      this.getSessionOfflineScope?.(binding.sessionId, binding.spaceKey)
    ).catch(() => null)
    const allowedProjectIds = new Set<string>()
    if (sessionScope?.projectId) allowedProjectIds.add(sessionScope.projectId)
    if (Array.isArray(sessionScope?.projectIds)) {
      for (const pid of sessionScope.projectIds) {
        if (pid) allowedProjectIds.add(pid)
      }
    }
    const projectNameById = sessionScope?.projectNameById ?? {}
    const allowedDeptIds =
      Array.isArray(sessionScope?.departmentIds) && sessionScope.departmentIds.length > 0
        ? new Set(sessionScope.departmentIds.filter(Boolean))
        : null

    let rawProjectFilter = optionalString(args, 'projectId') ?? optionalString(args, 'project')
    if (rawProjectFilter && this.resolveProjectSelector) {
      const mappedFilter = await Promise.resolve(
        this.resolveProjectSelector({
          selector: rawProjectFilter,
          spaceKey: binding.spaceKey,
          mode: binding.mode
        })
      ).catch(() => null)
      if (mappedFilter && mappedFilter.trim()) {
        rawProjectFilter = mappedFilter.trim()
      }
    }
    const projectFilterLower = rawProjectFilter?.toLowerCase()
    const deptFilter = optionalString(args, 'departmentId')
    const includeStale = args.includeStale === true
    const now = Date.now()
    const filterTags = Array.from(new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean)))
    if (filterTags.length === 0) {
      return { total: 0, truncated: false, items: [] }
    }

    const ranked: Array<{
      matchedCount: number
      updatedAt: string
      id: string
      projectId: string | null
      projectName?: string
      item: Record<string, unknown>
    }> = []
    for (const e of entries) {
      if (e.scope !== scope) continue
      if (e.audienceSessionId || e.sourceType === 'requirement_handoff') continue
      if (e.scope === 'project') {
        if (allowedProjectIds.size > 0 && (!e.projectId || !allowedProjectIds.has(e.projectId))) continue
        if (allowedProjectIds.size === 0 && !projectFilterLower) continue
      } else if (e.scope === 'department') {
        if (allowedDeptIds && (!e.departmentId || !allowedDeptIds.has(e.departmentId))) continue
      }
      if (!includeStale) {
        if (e.status !== 'active' && e.status !== 'conflicted') continue
        if (e.validUntil) {
          const until = Date.parse(e.validUntil)
          if (Number.isFinite(until) && until <= now) continue
        }
      }
      if (projectFilterLower) {
        const entryProjName = e.projectId ? projectNameById[e.projectId]?.toLowerCase() : undefined
        if (
          e.scope !== 'project' ||
          !e.projectId ||
          (e.projectId.toLowerCase() !== projectFilterLower && entryProjName !== projectFilterLower)
        ) {
          continue
        }
      }
      if (deptFilter && e.departmentId !== deptFilter) continue

      let matchedCount = 0
      if (filterTags.length > 0) {
        const entryLabels = new Set(
          [...(e.tags ?? []), ...(e.domains ?? [])].map((t) => t.trim().toLowerCase()).filter(Boolean)
        )
        for (const ft of filterTags) {
          if (entryLabels.has(ft)) matchedCount += 1
        }
        const passes = matchMode === 'all' ? matchedCount === filterTags.length : matchedCount > 0
        if (!passes) continue
      }

      const resolvedProjectName =
        scope === 'project' && e.projectId ? projectNameById[e.projectId] : undefined
      const item: Record<string, unknown> = {
        id: e.id,
        summary: e.shortSummary?.trim() || normalizeMemorySummary(undefined, e.title, MEMORY_SUMMARY_MAX_CHARS),
        ...(e.tags && e.tags.length > 0 ? { tags: e.tags } : {}),
        ...(e.status && e.status !== 'active' ? { status: e.status } : {})
      }

      ranked.push({
        matchedCount,
        updatedAt: e.updatedAt ?? '',
        id: e.id,
        projectId: e.projectId ?? null,
        projectName: resolvedProjectName,
        item
      })
    }

    ranked.sort(
      (a, b) =>
        b.matchedCount - a.matchedCount ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id)
    )
    const total = ranked.length
    const sliced = ranked.slice(0, limit)
    let hoistedProjectName: string | undefined
    if (scope === 'project' && sliced.length > 0) {
      const distinctProjects = new Set(
        sliced.map((r) => r.projectId ?? r.projectName ?? '').filter(Boolean)
      )
      if (distinctProjects.size === 1) {
        hoistedProjectName = sliced.find((r) => r.projectName)?.projectName
      } else if (distinctProjects.size > 1) {
        for (const r of sliced) {
          if (r.projectName) r.item.projectName = r.projectName
        }
      }
    }
    return {
      total,
      truncated: total > sliced.length,
      ...(hoistedProjectName ? { projectName: hoistedProjectName } : {}),
      items: sliced.map((r) => r.item)
    }
  }

  private async getOfflineEnterpriseMemories(
    binding: TokenBinding,
    ids: readonly string[]
  ): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>()
    if (binding.mode !== 'enterprise_direct' || ids.length === 0) return out
    const entries = this.getOfflineMemoryEntries?.(binding.spaceKey) ?? []
    const sessionScope = await Promise.resolve(
      this.getSessionOfflineScope?.(binding.sessionId, binding.spaceKey)
    ).catch(() => null)
    const allowedProjectIds = new Set<string>()
    if (sessionScope?.projectId) allowedProjectIds.add(sessionScope.projectId)
    if (Array.isArray(sessionScope?.projectIds)) {
      for (const pid of sessionScope.projectIds) {
        if (pid) allowedProjectIds.add(pid)
      }
    }
    const projectNameById = sessionScope?.projectNameById ?? {}
    const allowedDeptIds =
      Array.isArray(sessionScope?.departmentIds) && sessionScope.departmentIds.length > 0
        ? new Set(sessionScope.departmentIds.filter(Boolean))
        : null
    const idSet = new Set(ids)

    for (const e of entries) {
      if (!idSet.has(e.id)) continue
      if (e.scope === 'private' || e.audienceSessionId || e.sourceType === 'requirement_handoff') continue
      if (e.scope === 'project') {
        if (allowedProjectIds.size > 0 && (!e.projectId || !allowedProjectIds.has(e.projectId))) continue
      } else if (e.scope === 'department') {
        if (allowedDeptIds && (!e.departmentId || !allowedDeptIds.has(e.departmentId))) continue
      } else if (e.scope !== 'company') {
        continue
      }
      out.set(e.id, {
        id: e.id,
        version: e.version ?? 1,
        scope: e.scope,
        title: e.title,
        summary: e.shortSummary?.trim() || normalizeMemorySummary(undefined, e.title, MEMORY_SUMMARY_MAX_CHARS),
        content: e.summary,
        category: e.category,
        ...(e.factKind ? { factKind: e.factKind } : {}),
        tags: e.tags ?? [],
        ...(e.domains?.length ? { domains: e.domains } : {}),
        ...(e.projectId ? { projectId: e.projectId } : {}),
        ...(e.projectId && projectNameById[e.projectId]
          ? { projectName: projectNameById[e.projectId] }
          : {}),
        ...(e.departmentId ? { departmentId: e.departmentId } : {}),
        ...(e.conditions?.length ? { conditions: e.conditions } : {}),
        ...(e.validUntil ? { validUntil: e.validUntil } : {}),
        ...(e.status ? { status: e.status } : {}),
        ...(e.locked === true ? { locked: true } : {}),
        ...(e.conflictNote ? { conflictNote: e.conflictNote } : {}),
        ...(e.relatedPaths?.length ? { relatedPaths: e.relatedPaths } : {}),
        updatedAt: e.updatedAt,
        offlineCached: true
      })
    }
    return out
  }

  private async executeMemoryTool(
    binding: TokenBinding,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const requestedScope = optionalString(args, 'scope')?.toLowerCase()
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(KNOWLEDGE_SEARCH_MAX_LIMIT, Math.floor(args.limit)))
        : 10

    if (toolName === 'list_memory_summaries') {
      const summaryLimit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(MEMORY_SUMMARIES_MAX_LIMIT, Math.floor(args.limit)))
          : MEMORY_SUMMARIES_MAX_LIMIT
      const rawTags = typeof args.tags === 'string' ? [args.tags] : Array.isArray(args.tags) ? args.tags : []
      const tags = Array.from(
        new Set(
          rawTags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
        )
      )
      const matchMode: 'any' | 'all' =
        typeof args.matchMode === 'string' && args.matchMode.trim().toLowerCase() === 'all' ? 'all' : 'any'

      if ((requestedScope === 'personal' || requestedScope === 'private') && !binding.allowPersonal) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'personal_not_allowed',
            message:
              'Personal scope is not available in group chats or bot sessions. Use project, department, or company.'
          }
        }
      }

      if (tags.length === 0) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'tags_required',
            message:
              'At least 1 tag is required. Pick relevant tags from the Turn-1 Knowledge Network (full-scope listing without tags is disabled).'
          }
        }
      }

      if (binding.mode === 'personal_only' || requestedScope === 'personal' || requestedScope === 'private') {
        const localRes = await this.personalStore.listMemorySummaries({
          tags,
          matchMode,
          limit: summaryLimit
        })
        return {
          isError: false,
          data: {
            ok: true,
            scope: 'personal',
            localOnly: true,
            total: localRes.total,
            truncated: localRes.truncated,
            items: localRes.items
          }
        }
      }

      if (requestedScope !== 'project' && requestedScope !== 'department' && requestedScope !== 'company') {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'invalid_scope',
            message: binding.allowPersonal
              ? 'Specify scope: "personal", "project", "department", or "company".'
              : 'Specify scope: "project", "department", or "company".'
          }
        }
      }

      const proxyArgs: Record<string, unknown> = {
        ...args,
        scope: requestedScope,
        matchMode,
        limit: summaryLimit
      }
      if (tags.length > 0) proxyArgs.tags = tags
      else delete proxyArgs.tags

      const proxyRes = await this.forwardToServerProxy(
        binding,
        'memory',
        'list_memory_summaries',
        proxyArgs
      )
      if (proxyRes.status === 'ok') {
        return { isError: false, data: proxyRes.data }
      }
      if (proxyRes.status === 'server_error') {
        return { isError: true, data: proxyRes.data }
      }
      if (binding.mode === 'enterprise_shared_only') {
        return this.toToolResult(proxyRes)
      }
      const offline = await this.listOfflineEnterpriseSummaries(
        binding,
        args,
        requestedScope,
        tags,
        matchMode,
        summaryLimit
      )
      return {
        isError: false,
        data: {
          ok: true,
          scope: requestedScope,
          ...(offline.projectName ? { projectName: offline.projectName } : {}),
          offlineFallback: true,
          total: offline.total,
          truncated: offline.truncated,
          items: offline.items
        }
      }
    }

    if (toolName === 'get_memories') {
      if ((requestedScope === 'personal' || requestedScope === 'private') && !binding.allowPersonal) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'personal_not_allowed',
            message:
              'Personal scope is not available in group chats or bot sessions. Use project, department, or company.'
          }
        }
      }
      const ids: string[] = []
      const seenIds = new Set<string>()
      const addId = (val: unknown): void => {
        if (typeof val !== 'string') return
        const cleaned = val.trim()
        if (!cleaned || seenIds.has(cleaned) || ids.length >= MEMORY_GET_BATCH_MAX) return
        seenIds.add(cleaned)
        ids.push(cleaned)
      }
      if (Array.isArray(args.ids)) {
        for (const item of args.ids) addId(item)
      }
      addId(args.id)

      if (ids.length === 0) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'missing_ids',
            message: `Provide id or ids[] (1-${MEMORY_GET_BATCH_MAX} memory IDs) for get_memories.`
          }
        }
      }

      const mapLocalMemory = (m: {
        id: string
        version?: number
        title: string
        summary?: string
        content: string
        tags: string[]
        updatedAt: string
      }): Record<string, unknown> => ({
        id: m.id,
        version: m.version ?? 1,
        scope: 'personal',
        localOnly: true,
        title: m.title,
        summary: normalizeMemorySummary(m.summary, m.title, MEMORY_SUMMARY_MAX_CHARS),
        content: m.content,
        tags: m.tags,
        updatedAt: m.updatedAt
      })

      if (binding.mode === 'personal_only' || requestedScope === 'personal' || requestedScope === 'private') {
        const localRes = await this.personalStore.getMemoriesByIds(ids)
        return {
          isError: false,
          data: {
            ok: true,
            localOnly: true,
            memories: localRes.memories.map(mapLocalMemory),
            ...(localRes.notFoundIds.length > 0 ? { notFoundIds: localRes.notFoundIds } : {})
          }
        }
      }

      const localById = new Map<string, Record<string, unknown>>()
      const localMissing = new Set<string>()
      const remoteIds: string[] = []
      const wantsSharedOnly = Boolean(
        requestedScope && requestedScope !== 'personal' && requestedScope !== 'private'
      )

      if (binding.allowPersonal && !wantsSharedOnly) {
        const localRes = await this.personalStore.getMemoriesByIds(ids)
        for (const m of localRes.memories) {
          localById.set(m.id, mapLocalMemory(m))
        }
        for (const missingId of localRes.notFoundIds) {
          if (isPersonalMemoryId(missingId)) {
            localMissing.add(missingId)
          } else {
            remoteIds.push(missingId)
          }
        }
      } else {
        remoteIds.push(...ids)
      }

      if (remoteIds.length === 0) {
        const orderedMemories: Array<Record<string, unknown>> = []
        const notFoundIds: string[] = []
        for (const id of ids) {
          const hit = localById.get(id)
          if (hit) orderedMemories.push(hit)
          else if (localMissing.has(id)) notFoundIds.push(id)
        }
        return {
          isError: false,
          data: {
            ok: true,
            localOnly: true,
            memories: orderedMemories,
            ...(notFoundIds.length > 0 ? { notFoundIds } : {})
          }
        }
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'memory', 'get_memories', {
        ids: remoteIds
      })
      if (proxyRes.status === 'server_error') {
        return { isError: true, data: proxyRes.data }
      }

      const remoteById = new Map<string, Record<string, unknown>>()
      let offlineFallback = false
      if (proxyRes.status === 'ok') {
        const rawMemories = Array.isArray(proxyRes.data.memories) ? proxyRes.data.memories : []
        for (const raw of rawMemories) {
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const rec = raw as Record<string, unknown>
            if (typeof rec.id === 'string' && rec.id) {
              remoteById.set(rec.id, rec)
            }
          }
        }
      } else {
        if (binding.mode === 'enterprise_shared_only') {
          return this.toToolResult(proxyRes)
        }
        offlineFallback = true
        const offlineHits = await this.getOfflineEnterpriseMemories(binding, remoteIds)
        for (const [k, v] of offlineHits.entries()) {
          remoteById.set(k, v)
        }
      }

      const merged: Array<Record<string, unknown>> = []
      const notFoundIds: string[] = []
      for (const id of ids) {
        const hit = localById.get(id) ?? remoteById.get(id)
        if (hit) merged.push(hit)
        else notFoundIds.push(id)
      }
      return {
        isError: false,
        data: {
          ok: true,
          ...(offlineFallback ? { offlineFallback: true } : {}),
          memories: merged,
          ...(notFoundIds.length > 0 ? { notFoundIds } : {})
        }
      }
    }

    if (toolName === 'search_memory') {
      if (requestedScope === 'personal' && !binding.allowPersonal) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'personal_not_allowed',
            message: 'Personal scope is not available in group chats or bot sessions. Use project, department, or company.'
          }
        }
      }

      const queries = collectQueries(args)
      if (queries.length === 0) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'missing_query',
            message: 'Provide query or queries[] for search_memory.'
          }
        }
      }

      const personalHits: Array<Record<string, unknown>> = []
      if (binding.allowPersonal && (!requestedScope || requestedScope === 'personal')) {
        const allLocal = await this.personalStore.listMemories()
        const scored = allLocal
          .map((m) => ({
            score: scoreLocalMemoryMatch(
              {
                title: m.title,
                content: m.content,
                tags: m.tags
              },
              queries
            ),
            m
          }))
          .filter((x) => x.score >= MIN_LOCAL_MEMORY_SCORE)
          .sort((a, b) => b.score - a.score || b.m.updatedAt.localeCompare(a.m.updatedAt))
          .slice(0, limit)
        for (const { m } of scored) {
          personalHits.push(
            slimSearchMemoryItem(
              {
                id: m.id,
                version: m.version ?? 1,
                scope: 'personal',
                title: m.title,
                content: m.content
              },
              { scope: 'personal' }
            )
          )
        }
      }

      // Personal Space OR explicit personal-only query -> 0 HTTP requests to server!
      if (binding.mode === 'personal_only' || requestedScope === 'personal') {
        return {
          isError: false,
          data: {
            ok: true,
            localOnly: true,
            items: personalHits,
            total: personalHits.length
          }
        }
      }

      // Enterprise shared search (with scoped offline fallback ONLY for enterprise_direct on transport/offline failure!)
      const serverArgs = { ...args }
      delete serverArgs.scope
      if (requestedScope && requestedScope !== 'personal') {
        serverArgs.scope = requestedScope
      }
      const proxyRes = await this.forwardToServerProxy(binding, 'memory', 'search_memory', serverArgs)
      if (proxyRes.status === 'server_error') {
        // Server responded with a real validation/auth/application error — NEVER fall back to offline cache!
        return { isError: true, data: proxyRes.data }
      }
      let sharedHits: Array<Record<string, unknown>> = []
      let offlineFallback = false
      if (proxyRes.status === 'ok') {
        const rawItems = Array.isArray(proxyRes.data.items)
          ? proxyRes.data.items
          : Array.isArray(proxyRes.data.memories)
            ? proxyRes.data.memories
            : Array.isArray(proxyRes.data.hits)
              ? proxyRes.data.hits
              : []
        sharedHits = rawItems
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
          .map((item) => slimSearchMemoryItem(item))
      } else {
        // Fail closed for `enterprise_shared_only` (group chats / Requirement Bot / scheduled / peerTask):
        // NEVER query host-employee `memoryIndexCache`!
        if (binding.mode === 'enterprise_shared_only') {
          return this.toToolResult(proxyRes)
        }
        offlineFallback = true
        sharedHits = await this.searchOfflineEnterpriseCache(binding, args, queries, limit)
      }

      const seenIds = new Set<string>()
      const merged: Array<Record<string, unknown>> = []
      for (const hit of [...sharedHits, ...personalHits]) {
        const hitId = typeof hit.id === 'string' ? hit.id : ''
        if (hitId && seenIds.has(hitId)) continue
        if (hitId) seenIds.add(hitId)
        merged.push(hit)
        if (merged.length >= limit) break
      }

      return {
        isError: false,
        data: {
          ok: true,
          ...(offlineFallback ? { offlineFallback: true } : {}),
          items: merged,
          total: merged.length
        }
      }
    }

    if (toolName === 'save_memory') {
      const title = requireString(args, 'title')
      const content = requireString(args, 'content')

      if (requestedScope === 'personal' || requestedScope === 'private') {
        if (!binding.allowPersonal) {
          return {
            isError: true,
            data: {
              ok: false,
              error: 'personal_not_allowed',
              message:
                'Personal scope is disabled in group chats and Requirement Bot sessions. Choose scope="project", "department", or "company".'
            }
          }
        }
        const saved = await this.personalStore.addMemory({
          title,
          summary: optionalString(args, 'summary'),
          content,
          tags: optionalStringArray(args, 'tags')
        })
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'memory',
            action: 'add',
            scope: 'personal',
            localOnly: true,
            id: saved.id,
            title: saved.title,
            summary: saved.summary,
            version: saved.version ?? 1,
            status: 'active',
            undoable: true
          }
        }
      }

      if (binding.mode === 'personal_only') {
        const saved = await this.personalStore.addMemory({
          title,
          summary: optionalString(args, 'summary'),
          content,
          tags: optionalStringArray(args, 'tags')
        })
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'memory',
            action: 'add',
            scope: 'personal',
            localOnly: true,
            id: saved.id,
            title: saved.title,
            summary: saved.summary,
            version: saved.version ?? 1,
            status: 'active',
            undoable: true
          }
        }
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'memory', 'save_memory', args)
      return this.toToolResult(
        proxyRes,
        'Enterprise server is currently offline; cannot save shared team memory. Use scope="personal" to save a local-only note.'
      )
    }

    if (toolName === 'update_memory') {
      const id = requireString(args, 'id')
      const action = requireString(args, 'action').toLowerCase()
      if (
        this.isPreCompactGuarded(binding, args) &&
        (action === 'mark_stale' || action === 'remove' || action === 'delete')
      ) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'pre_compact_action_blocked',
            message: 'Destructive or mark_stale memory actions are blocked during pre-compact extraction.'
          }
        }
      }
      const wantsPersonalScope =
        !requestedScope || requestedScope === 'personal' || requestedScope === 'private'
      const isPersonalTarget =
        binding.mode === 'personal_only' ||
        requestedScope === 'personal' ||
        requestedScope === 'private' ||
        (wantsPersonalScope &&
          (isPersonalMemoryId(id) ||
            (binding.allowPersonal && Boolean(await this.personalStore.getMemory(id)))))

      if (isPersonalTarget) {
        if (!binding.allowPersonal) {
          return {
            isError: true,
            data: {
              ok: false,
              error: 'personal_not_allowed',
              message: 'Cannot modify local personal memories from a group chat or bot session.'
            }
          }
        }
        const existing = await this.personalStore.getMemory(id)
        if (!existing) {
          return {
            isError: true,
            data: { ok: false, error: 'not_found', message: `Personal memory "${id}" not found.` }
          }
        }
        const prevVersion = existing.version ?? 1
        if (action === 'mark_stale') {
          await this.personalStore.removeMemory(id)
          return {
            isError: false,
            data: {
              ok: true,
              kind: 'memory',
              action: 'mark_stale',
              scope: 'personal',
              localOnly: true,
              id,
              title: existing.title,
              status: 'stale',
              undoable: false
            }
          }
        }
        if (action === 'flag_conflict') {
          return {
            isError: true,
            data: {
              ok: false,
              error: 'invalid_action',
              message: 'Personal memories are local single-user notes; use action="patch" or "replace" directly.'
            }
          }
        }
        let nextContent = existing.content
        if (action === 'patch') {
          const oldText = optionalString(args, 'oldText')
          const newText = typeof args.newText === 'string' ? args.newText : undefined
          if (oldText && newText !== undefined) {
            if (!existing.content.includes(oldText)) {
              return {
                isError: true,
                data: { ok: false, error: 'old_text_not_found', message: 'oldText not found in personal memory content.' }
              }
            }
            nextContent = existing.content.replace(oldText, newText)
          } else if (typeof args.content === 'string' && args.content.trim()) {
            nextContent = args.content.trim()
          }
        } else if (action === 'replace') {
          nextContent = requireString(args, 'content')
        } else {
          return {
            isError: true,
            data: { ok: false, error: 'invalid_action', message: `Unsupported update_memory action "${action}".` }
          }
        }

        const updated = await this.personalStore.patchMemory(id, {
          title: optionalString(args, 'title'),
          summary: optionalString(args, 'summary'),
          content: nextContent,
          tags: optionalStringArray(args, 'tags')
        })
        if (!updated) {
          return {
            isError: true,
            data: { ok: false, error: 'not_found', message: `Personal memory "${id}" not found.` }
          }
        }
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'memory',
            action,
            scope: 'personal',
            localOnly: true,
            id: updated.id,
            title: updated.title,
            summary: updated.summary,
            version: updated.version ?? prevVersion + 1,
            previousVersion: prevVersion,
            status: 'active',
            undoable: true
          }
        }
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'memory', 'update_memory', args)
      return this.toToolResult(
        proxyRes,
        'Enterprise server is currently offline; cannot update shared team memory.'
      )
    }

    return {
      isError: true,
      data: { ok: false, error: 'unknown_tool', message: `Unknown memory tool: ${toolName}` }
    }
  }

  private async executeSkillTool(
    binding: TokenBinding,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
    const requestedScope = optionalString(args, 'scope')?.toLowerCase()
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(KNOWLEDGE_SEARCH_MAX_LIMIT, Math.floor(args.limit)))
        : 10

    if (toolName === 'search_skill') {
      if (requestedScope === 'personal' && !binding.allowPersonal) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'personal_not_allowed',
            message: 'Personal scope is not available in group chats or bot sessions.'
          }
        }
      }

      const queries = collectQueries(args)
      const personalHits: Array<Record<string, unknown>> = []
      if (binding.allowPersonal && (!requestedScope || requestedScope === 'personal')) {
        const allLocal = await this.personalStore.listSkills()
        const scored = allLocal
          .map((s) => ({
            score: scoreLocalTextMatch(`${s.slug}\n${s.name}\n${s.description}\n${s.content}`, queries),
            s
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || b.s.updatedAt.localeCompare(a.s.updatedAt))
          .slice(0, limit)
        for (const { s } of scored) {
          personalHits.push({
            id: s.slug,
            slug: s.slug,
            name: s.name,
            description: s.description,
            scope: 'personal',
            localOnly: true,
            version: s.version ?? 1,
            updatedAt: s.updatedAt
          })
        }
      }

      if (binding.mode === 'personal_only' || requestedScope === 'personal') {
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'skill',
            action: 'search',
            localOnly: true,
            items: personalHits,
            total: personalHits.length
          }
        }
      }

      const serverArgs = { ...args }
      delete serverArgs.scope
      if (requestedScope && requestedScope !== 'personal') {
        serverArgs.scope = requestedScope
      }
      const proxyRes = await this.forwardToServerProxy(binding, 'skill', 'search_skill', serverArgs)
      if (proxyRes.status === 'server_error') {
        return { isError: true, data: proxyRes.data }
      }
      const sharedHits =
        proxyRes.status === 'ok'
          ? (Array.isArray(proxyRes.data.items)
              ? proxyRes.data.items
              : Array.isArray(proxyRes.data.skills)
                ? proxyRes.data.skills
                : []
            ).filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          : []

      const seenSlugs = new Set<string>()
      const merged: Array<Record<string, unknown>> = []
      for (const hit of [...sharedHits, ...personalHits]) {
        const key = typeof hit.slug === 'string' ? hit.slug : typeof hit.id === 'string' ? hit.id : ''
        if (key && seenSlugs.has(key)) continue
        if (key) seenSlugs.add(key)
        merged.push(hit)
        if (merged.length >= limit) break
      }

      return {
        isError: false,
        data: {
          ok: true,
          kind: 'skill',
          action: 'search',
          items: merged,
          total: merged.length
        }
      }
    }

    if (toolName === 'read_skill') {
      const slug = optionalString(args, 'slug')
      const id = optionalString(args, 'id')
      if (requestedScope === 'personal' && !binding.allowPersonal) {
        return {
          isError: true,
          data: { ok: false, error: 'personal_not_allowed', message: 'Personal skills are unavailable in group/bot sessions.' }
        }
      }
      if (
        binding.allowPersonal &&
        (binding.mode === 'personal_only' || requestedScope === 'personal' || !requestedScope)
      ) {
        const lookupSlug = slug || id
        if (lookupSlug) {
          try {
            const local = await this.personalStore.getSkill(lookupSlug)
            if (local) {
              return {
                isError: false,
                data: {
                  ok: true,
                  kind: 'skill',
                  action: 'read',
                  scope: 'personal',
                  localOnly: true,
                  id: local.slug,
                  slug: local.slug,
                  name: local.name,
                  description: local.description,
                  content: local.content,
                  version: local.version ?? 1
                }
              }
            }
          } catch {
            // non-slug UUID -> fall through to server
          }
        }
        if (binding.mode === 'personal_only' || requestedScope === 'personal') {
          return {
            isError: true,
            data: { ok: false, error: 'not_found', message: `Personal skill "${slug || id || ''}" not found.` }
          }
        }
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'skill', 'read_skill', args)
      return this.toToolResult(proxyRes, 'Enterprise server is offline.')
    }

    if (toolName === 'save_skill') {
      const name = requireString(args, 'name')
      const description = optionalString(args, 'description') ?? ''
      const content = requireString(args, 'content')

      const saveLocalPersonalSkill = async (): Promise<{ isError: boolean; data: Record<string, unknown> }> => {
        const rawSlug = optionalString(args, 'slug')
        const candidateSlug = rawSlug ? rawSlug.trim().toLowerCase() : sanitizePersonalSkillSlug(name)
        let existingBefore = null
        try {
          existingBefore = await this.personalStore.getSkill(candidateSlug)
        } catch {
          existingBefore = null
        }
        const saved = await this.personalStore.upsertSkill({
          slug: existingBefore ? existingBefore.slug : (rawSlug ?? candidateSlug),
          name,
          description,
          content
        })
        if (existingBefore) {
          const prevVersion = existingBefore.version ?? 1
          return {
            isError: false,
            data: {
              ok: true,
              kind: 'skill',
              action: 'update',
              scope: 'personal',
              localOnly: true,
              id: saved.slug,
              slug: saved.slug,
              name: saved.name,
              title: saved.name,
              version: saved.version ?? prevVersion + 1,
              previousVersion: prevVersion,
              status: 'active',
              undoable: true
            }
          }
        }
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'skill',
            action: 'create',
            scope: 'personal',
            localOnly: true,
            id: saved.slug,
            slug: saved.slug,
            name: saved.name,
            title: saved.name,
            version: saved.version ?? 1,
            status: 'active',
            undoable: true
          }
        }
      }

      if (requestedScope === 'personal' || requestedScope === 'private') {
        if (!binding.allowPersonal) {
          return {
            isError: true,
            data: {
              ok: false,
              error: 'personal_not_allowed',
              message: 'Personal scope is disabled in group chats and Requirement Bot sessions. Choose scope="department" or "company".'
            }
          }
        }
        return saveLocalPersonalSkill()
      }

      if (binding.mode === 'personal_only') {
        return saveLocalPersonalSkill()
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'skill', 'save_skill', args)
      return this.toToolResult(
        proxyRes,
        'Enterprise server is offline; cannot save shared team skill. Use scope="personal" for a local skill.'
      )
    }

    if (toolName === 'update_skill') {
      const action = requireString(args, 'action').toLowerCase()
      if (
        this.isPreCompactGuarded(binding, args) &&
        (action === 'mark_deprecated' || action === 'remove' || action === 'delete')
      ) {
        return {
          isError: true,
          data: {
            ok: false,
            error: 'pre_compact_action_blocked',
            message: 'Destructive or mark_deprecated skill actions are blocked during pre-compact extraction.'
          }
        }
      }
      const slug = optionalString(args, 'slug') ?? optionalString(args, 'id')
      const wantsPersonalScope =
        !requestedScope || requestedScope === 'personal' || requestedScope === 'private'
      let existingLocal = null
      if (binding.allowPersonal && wantsPersonalScope && slug) {
        try {
          existingLocal = await this.personalStore.getSkill(slug)
        } catch {
          existingLocal = null
        }
      }
      const isPersonalTarget =
        binding.mode === 'personal_only' ||
        requestedScope === 'personal' ||
        requestedScope === 'private' ||
        Boolean(existingLocal)

      if (isPersonalTarget) {
        if (!binding.allowPersonal) {
          return {
            isError: true,
            data: { ok: false, error: 'personal_not_allowed', message: 'Cannot modify personal skills from group/bot sessions.' }
          }
        }
        if (!slug || !existingLocal) {
          return {
            isError: true,
            data: { ok: false, error: 'not_found', message: `Personal skill "${slug ?? ''}" not found.` }
          }
        }
        const prevVersion = existingLocal.version ?? 1
        if (action === 'mark_deprecated') {
          await this.personalStore.removeSkill(existingLocal.slug)
          return {
            isError: false,
            data: {
              ok: true,
              kind: 'skill',
              action: 'mark_deprecated',
              scope: 'personal',
              localOnly: true,
              id: existingLocal.slug,
              slug: existingLocal.slug,
              name: existingLocal.name,
              title: existingLocal.name,
              status: 'deprecated',
              undoable: false
            }
          }
        }
        let nextContent = existingLocal.content
        if (action === 'patch') {
          const oldText = optionalString(args, 'oldText')
          const newText = typeof args.newText === 'string' ? args.newText : undefined
          if (oldText && newText !== undefined) {
            if (!existingLocal.content.includes(oldText)) {
              return {
                isError: true,
                data: { ok: false, error: 'old_text_not_found', message: 'oldText not found in personal skill content.' }
              }
            }
            nextContent = existingLocal.content.replace(oldText, newText)
          } else if (typeof args.content === 'string' && args.content.trim()) {
            nextContent = args.content.trim()
          }
        } else if (action === 'edit') {
          nextContent = requireString(args, 'content')
        } else {
          return {
            isError: true,
            data: { ok: false, error: 'invalid_action', message: `Unsupported update_skill action "${action}".` }
          }
        }

        const saved = await this.personalStore.upsertSkill({
          slug: existingLocal.slug,
          name: optionalString(args, 'name') ?? existingLocal.name,
          description: optionalString(args, 'description') ?? existingLocal.description,
          content: nextContent
        })
        return {
          isError: false,
          data: {
            ok: true,
            kind: 'skill',
            action,
            scope: 'personal',
            localOnly: true,
            id: saved.slug,
            slug: saved.slug,
            name: saved.name,
            title: saved.name,
            version: saved.version ?? prevVersion + 1,
            previousVersion: prevVersion,
            status: 'active',
            undoable: true
          }
        }
      }

      const proxyRes = await this.forwardToServerProxy(binding, 'skill', 'update_skill', args)
      return this.toToolResult(proxyRes, 'Enterprise server is offline.')
    }

    return {
      isError: true,
      data: { ok: false, error: 'unknown_tool', message: `Unknown skill tool: ${toolName}` }
    }
  }
}
