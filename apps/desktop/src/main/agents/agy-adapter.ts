import { textDelta } from '../workspace/checkpoints.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { agentName, isCustomAgentKind, readTokenUsage, type AgentKind } from '@tboat/protocol'
import {
  buildAugmentedEnv,
  DEFAULT_AGY_APP_DATA_DIR,
  prepareIsolatedAgyGeminiDir
} from '@tboat/connector'
import type {
  AgentCapabilitiesSnapshot,
  AgentModelCatalog,
  AgentNativeCommand,
  AgentStreamEvent,
  AppSettings,
  ApprovalDecision,
  ApprovalOption,
  AskQuestionOption,
  AvailableSkillItem,
  FileChangeRecord,
  LocalAttachment,
  ModelOption,
  NativeSubagent,
  PermissionMode,
  PlanStep,
  PromptMentionRef,
  PromptNativeCommandRef,
  PromptSkillRef,
  ReasoningEffort,
  RespondAskQuestionInput,
  SessionUsage,
  SendMessageInput,
  TboatMcpEnv
} from '../../shared/types.js'
import { isVisionImageAttachment, resolveVisionImageMime } from '../../shared/attachments.js'
import {
  formatComputerToolTitle,
  isComputerServerName,
  parsePrefixedComputerMcpTool,
  resolveCanonicalComputerToolName
} from '../../shared/computer-tools.js'
import {
  SUBAGENT_MCP_TOOL_NAMES,
  type SubagentMcpToolName,
  isComputerMcpToolCall,
  isDestructiveTboatKnowledgeToolCall,
  isMutatingComputerMcpToolCall,
  isSafeAutoApproveComputerMcpToolCall,
  isSafeAutoApproveSubagentMcpToolCall,
  isSafeAutoApproveTboatKnowledgeToolCall,
  isSubagentMcpToolName
} from '../../shared/knowledge-extraction.js'
import { getMainLocale, tMain, type MainTranslationKey } from '../i18n.js'
import { AGENT_BINARIES } from '../../shared/agents.js'
import { acpArguments } from './external-agents.js'
import { acpModelCatalog, applyAcpOptions, checkAcpAccess, cursorModelCatalog, type AcpSessionOptions } from './acp-options.js'
import { resolveContextWindow3Tier } from './context-window.js'
import {
  JsonRpcError,
  JsonRpcStdioClient,
  type JsonRpcNotification,
  type JsonRpcServerRequest
} from './jsonrpc-stdio.js'
import {
  ThreadResumeMissError,
  type AgentAdapter,
  type AgentForkedTurnParams,
  type AgentForkedTurnResult,
  type AgentLiveConfigPatch,
  type AgentRuntimeIsolation,
  type AgentSendTurnParams,
  type AgentTurnCallbacks,
  type BrowserMcpConfig,
  type ComputerMcpConfig,
  type LocalKnowledgeMcpConfig,
  type SubagentMcpConfig,
  type WorkbenchMcpConfig
} from './types.js'

const EFFORT_ORDER: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000
const DEFAULT_MAX_RUNTIMES = 8
const DEFAULT_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000

const RESOURCE_LINK_ERROR_RE =
  /\bresource[_\s-]?link\b|\b(?:unsupported|unknown|unrecognized|invalid)\s+(?:content[\s_-]*(?:block|part|item|type)|block[\s_-]*type|prompt[\s_-]*(?:block|part|item|type)|resource(?:[\s_-]*type)?)\b|\b(?:content|prompt)\s+(?:block|part|item)\b[^.\n]{0,40}\b(?:unsupported|not\s+supported|unknown|invalid)\b/i

type AcpKind = Exclude<AgentKind, 'codex'>

export interface AgyAdapterOptions {
  kind?: AcpKind
  onQuotaUpdate?: (kind: AcpKind, payload: unknown) => void
  idleTtlMs?: number
  idleSweepIntervalMs?: number
  maxRuntimes?: number
  catalogCacheTtlMs?: number
  resolveAgyAccountKey?: () => string
}

export function isUnsupportedResourceLinkError(message: string): boolean {
  return RESOURCE_LINK_ERROR_RE.test(message)
}

const AGY_WORKFLOW_HINT_KEYS: Record<string, MainTranslationKey> = {
  goal: 'agy.workflow.goal',
  compact: 'agy.workflow.compact',
  schedule: 'agy.workflow.schedule',
  browser: 'agy.workflow.browser',
  plan: 'agy.workflow.plan',
  'grill-me': 'agy.workflow.grillMe',
  teamwork: 'agy.workflow.teamwork',
  learn: 'agy.workflow.learn',
  boost: 'agy.workflow.boost',
  swarm: 'agy.workflow.swarm'
}

const AGY_CORE_WORKFLOW_NAMES = new Set(Object.keys(AGY_WORKFLOW_HINT_KEYS))

function parseAcpCommands(raw: unknown, agentType: AcpKind): AgentNativeCommand[] {
  if (!Array.isArray(raw)) return []
  const commands: AgentNativeCommand[] = []
  const seen = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawName = typeof rec.name === 'string' ? rec.name.replace(/^\/+/, '').trim() : ''
    if (!rawName || seen.has(rawName)) continue
    seen.add(rawName)

    const description =
      typeof rec.description === 'string' ? rec.description.trim() : ''
    const inputObj =
      rec.input && typeof rec.input === 'object'
        ? (rec.input as Record<string, unknown>)
        : undefined
    const rawHint =
      typeof inputObj?.hint === 'string' && inputObj.hint.trim()
        ? inputObj.hint.trim()
        : undefined

    const isWorkflow = agentType !== 'antigravity' || AGY_CORE_WORKFLOW_NAMES.has(rawName)
    const hintKey = agentType === 'antigravity' ? AGY_WORKFLOW_HINT_KEYS[rawName] : undefined
    const localizedHint = hintKey ? tMain(hintKey) : undefined
    commands.push({
      name: rawName,
      description: description || (isWorkflow ? localizedHint || rawName : rawName),
      kind: isWorkflow ? 'workflow' : 'skill',
      inputHint: rawHint ?? (isWorkflow ? localizedHint : undefined),
      agentType
    })
  }

  return commands
}

export function agyCommandsToSkills(commands: AgentNativeCommand[]): AvailableSkillItem[] {
  return commands
    .filter((c) => c.kind === 'skill')
    .map((c) => ({
      slug: c.name,
      name: c.name,
      description: c.description || 'Antigravity Skill',
      path: c.path || '',
      source: 'local' as const,
      agentType: 'antigravity' as const
    }))
}

interface PendingAgyApproval {
  approvalId: string
  subagentId?: string
  options: ApprovalOption[]
  resolve: (result: unknown) => void
}

type AcpQuestionResponse = {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}

interface PendingAgyQuestion {
  questionId: string
  subagentId?: string
  options: AskQuestionOption[]
  resolve: (result: AcpQuestionResponse) => void
}

interface AcpSubagentState {
  id: string
  parentSubagentId: string | null
  messageId: string
  title: string | null
  description: string | null
  role: string | null
  model?: string
  cwd?: string | null
  status: string
  synthetic?: boolean
  realSessionId?: string | null
  activeThinkingId: string | null
  activeTextId: string | null
  emittedSessionMessages: Set<string>
  startedTools: Map<string, { name: string; title: string; output: string; imageIds?: Set<string> }>
}

const TERMINAL_ACP_SUBAGENT_STATUSES = new Set<string>([
  'completed',
  'end_turn',
  'idle',
  'errored',
  'error',
  'failed',
  'cancelled',
  'canceled',
  'stopped',
  'shutdown',
  'refusal',
  'max_tokens',
  'max_turn_requests'
])

interface ActiveAcpTurn {
  messageId: string
  /** ACP sessionId owning this turn (prevents late notifications from timed-out forks bleeding in) */
  acpSessionId?: string
  turnId: string
  startedAtMs: number
  callbacks: AgentTurnCallbacks
  /** When true (zero-spawn forked triage turn), auto-cancel all permission/question requests silently */
  declineAllApprovals?: boolean
  /** When true (pre-compact warm extraction), allow ONLY safe non-destructive tboat knowledge MCP calls */
  knowledgeExtractionOnly?: boolean
  /** Single-invocation prompt occupancy captured from live ACP usage_update (prevents multi-step sum inflation) */
  lastUsageUpdateUsed?: number
  lastUsageUpdateWindow?: number
  activeThinkingId: string | null
  activeTextId: string | null
  startedTools: Map<string, { name: string; title: string; output: string; imageIds?: Set<string> }>
}

interface AcpSessionRuntime {
  sessionId: string
  client: JsonRpcStdioClient
  acpSessionId: string | null
  supportsQuota?: boolean
  supportsSessionClose: boolean
  supportsResume: boolean
  supportsFork: boolean
  supportsAdditionalDirectories: boolean
  options: AcpSessionOptions
  cwd: string
  permissionMode: PermissionMode
  appliedModeId: string | null
  appliedModelId: string | null
  appliedModelKey: string | null
  hasKnowledgeMcp: boolean
  hasTboatMcp: boolean
  hasComputerMcp: boolean
  hasWorkbenchMcp: boolean
  hasSubagentMcp: boolean
  usesEagerConfigFile: boolean
  usesEagerSubagentConfigFile: boolean
  agyGeminiDir?: string | null
  overlayGeminiDir?: string | null
  skillsBaseDir?: string | null
  lastContextWindow?: number
  needsPostCompactContextRefresh?: boolean
  runtimeFingerprint: string
  envFingerprint: string
  lastUsedAt: number
  lastTurnCompletedAt: number
  initializing: boolean
  suppressUpdates: boolean
  availableCommands: AgentNativeCommand[]
  onEvent: (event: AgentStreamEvent) => void
  activeTurn: ActiveAcpTurn | null
  abandonedForkIds: Set<string>
  subagents: Map<string, AcpSubagentState>
  subagentAliases: Map<string, string>
  pendingApprovals: Map<string, PendingAgyApproval>
  pendingQuestions: Map<string, PendingAgyQuestion>
}

function envFingerprintOf(
  bin: string,
  extraEnv: Record<string, string>,
  agyGeminiDir?: string | null,
  accountKey?: string | null
): string {
  const sortedEnv = Object.entries(extraEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\0')
  return `${agyGeminiDir ?? ''}\0${accountKey ?? ''}\0${bin}\0${sortedEnv}`
}

// ACP discovers commands from the workspace as well as the space's Gemini directory.
function commandScope(cwd: string, envFingerprint: string): string {
  return `${path.resolve(cwd)}\0${envFingerprint}`
}

function deriveAgyBoardMcpUrl(mcpUrl: string): string {
  const trimmed = mcpUrl.trim().replace(/\/+$/, '')
  if (/\/mcp\/board$/i.test(trimmed)) return trimmed
  if (/\/mcp(?:\/[a-z0-9_-]+)?$/i.test(trimmed)) {
    return trimmed.replace(/\/mcp(?:\/[a-z0-9_-]+)?$/i, '/mcp/board')
  }
  return `${trimmed}/mcp/board`
}

function deriveAgyServerKnowledgeUrl(mcpUrl: string, kind: 'memory' | 'skill'): string {
  const trimmed = mcpUrl.trim().replace(/\/+$/, '')
  if (/\/mcp(?:\/[a-z0-9_-]+)?$/i.test(trimmed)) {
    return trimmed.replace(/\/mcp(?:\/[a-z0-9_-]+)?$/i, `/mcp/${kind}`)
  }
  return `${trimmed}/mcp/${kind}`
}

const AGY_MANAGED_MCP_SERVER_KEYS = [
  'tboat',
  'tboat-memory',
  'tboat-skill',
  'tboat_memory',
  'tboat_skill',
  'tboat-subagent',
  'tboat_subagent'
] as const

function buildEagerSubagentMcpEntry(subagentMcp: SubagentMcpConfig): Record<string, unknown> {
  const tools: Record<string, { eager: true }> = {}
  for (const name of SUBAGENT_MCP_TOOL_NAMES) {
    tools[name] = { eager: true }
  }
  return {
    url: subagentMcp.mcpUrl,
    headers: { Authorization: `Bearer ${subagentMcp.token}` },
    tools
  }
}

async function readSafeAgyMcpConfig(
  configPath: string
): Promise<{ raw: string | null; obj: Record<string, unknown> }> {
  try {
    const raw = await readFile(configPath, 'utf8')
    const trimmed = raw.trim()
    if (!trimmed) {
      return { raw, obj: {} }
    }
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { raw, obj: { ...(parsed as Record<string, unknown>) } }
    }
    return { raw, obj: {} }
  } catch {
    return { raw: null, obj: {} }
  }
}

async function ensureSymlinkTarget(
  linkPath: string,
  targetPath: string,
  type: 'dir' | 'file'
): Promise<void> {
  const resolvedTarget = path.resolve(targetPath)
  try {
    const st = await lstat(linkPath)
    if (st.isSymbolicLink()) {
      const existing = await readlink(linkPath)
      const resolvedExisting = path.resolve(path.dirname(linkPath), existing)
      if (resolvedExisting === resolvedTarget) return
    }
    await rm(linkPath, { recursive: true, force: true })
  } catch {
    // linkPath does not exist yet
  }
  await symlink(resolvedTarget, linkPath, type)
}

export function getAgySessionOverlayDir(baseGeminiDir: string, sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  return path.join(path.dirname(path.resolve(baseGeminiDir)), 'session-gemini', hash)
}

/**
 * Strips any legacy/managed TBoat knowledge entries (`tboat`, `tboat-memory`, `tboat-skill`)
 * from base `<geminiDir>/config/mcp_config.json` so base config remains 100% pure user config
 * and probes never hit dead ephemeral ports from prior runs.
 */
export async function stripManagedAgyMcpConfig(agyGeminiDir: string): Promise<boolean> {
  const configPath = path.join(path.resolve(agyGeminiDir), 'config', 'mcp_config.json')
  const { raw, obj } = await readSafeAgyMcpConfig(configPath)
  if (raw === null) return false
  const prevServers =
    obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? { ...(obj.mcpServers as Record<string, unknown>) }
      : null
  if (!prevServers) return false

  let changed = false
  for (const key of AGY_MANAGED_MCP_SERVER_KEYS) {
    if (key in prevServers) {
      delete prevServers[key]
      changed = true
    }
  }
  if (!changed) return false

  const nextObj: Record<string, unknown> = {
    ...obj,
    mcpServers: prevServers
  }
  const nextRaw = `${JSON.stringify(nextObj, null, 2)}\n`
  const tmpPath = `${configPath}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmpPath, nextRaw, 'utf8')
  await rename(tmpPath, configPath)
  return true
}

/**
 * Removes stale per-session overlay directories under `<path.dirname(baseGeminiDir)>/session-gemini`
 * that are not currently owned by any live AGY runtime.
 */
export async function cleanupStaleAgySessionOverlays(
  baseGeminiDir: string,
  keepDirs?: ReadonlySet<string>
): Promise<number> {
  const rootDir = path.join(path.dirname(path.resolve(baseGeminiDir)), 'session-gemini')
  let entries: string[]
  try {
    entries = await readdir(rootDir)
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    const fullPath = path.resolve(rootDir, entry)
    if (keepDirs?.has(fullPath)) continue
    await rm(fullPath, { recursive: true, force: true }).catch(() => undefined)
    removed += 1
  }
  return removed
}

export interface PreparedAgySessionOverlay {
  overlayDir: string
  skillsBaseDir: string | null
  baseGeminiDir: string
}

/**
 * Creates/updates a lightweight per-session isolated `--gemini-dir` overlay:
 * `<path.dirname(baseGeminiDir)>/session-gemini/<sha256(sessionId).slice(0,16)>`
 *
 * Guarantees:
 * - Every AGY session carries its own per-session `knowledgeMcp.token` (zero cross-session hijacking!).
 * - `enterprise_shared_only` (`allowPersonal === false`) symlinks `config/skills` to `sharedAgyGeminiDir`
 *   and NEVER inherits user personal MCP servers from base `mcp_config.json`.
 * - Knowledge-disabled sessions (`knowledgeMcp == null`, e.g. `review`, `handoff`, personal `scheduled`/`peerTask`)
 *   get an empty `config/skills` directory and `{ "mcpServers": {} }` so `tboat-memory`/`tboat-skill` are NEVER mounted.
 * - OAuth auth, brain, and native session state stay linked via `<overlay>/<agyAppDataDirName>` -> `<baseGeminiDir>/<agyAppDataDirName>`.
 */
export async function prepareAgySessionOverlayDir(params: {
  sessionId: string
  baseGeminiDir: string
  sharedAgyGeminiDir?: string | null
  agyAppDataDirName: string
  knowledgeMcp?: LocalKnowledgeMcpConfig | null
  subagentMcp?: SubagentMcpConfig | null
}): Promise<PreparedAgySessionOverlay> {
  const baseGeminiDir = path.resolve(params.baseGeminiDir)
  const sharedAgyGeminiDir = path.resolve(
    params.sharedAgyGeminiDir?.trim() || path.join(path.dirname(baseGeminiDir), 'shared-gemini')
  )
  await prepareIsolatedAgyGeminiDir(baseGeminiDir, params.agyAppDataDirName)
  await stripManagedAgyMcpConfig(baseGeminiDir).catch(() => undefined)

  const overlayDir = getAgySessionOverlayDir(baseGeminiDir, params.sessionId)
  const overlayConfigDir = path.join(overlayDir, 'config')
  await mkdir(overlayConfigDir, { recursive: true })

  // Keep OAuth auth, brain, and ACP session persistence linked to base appDataDir
  await ensureSymlinkTarget(
    path.join(overlayDir, params.agyAppDataDirName),
    path.join(baseGeminiDir, params.agyAppDataDirName),
    'dir'
  )

  // Symlink optional base config metadata (.migrated, config.json, projects) when present
  const baseConfigDir = path.join(baseGeminiDir, 'config')
  for (const item of [
    { name: '.migrated', type: 'file' as const },
    { name: 'config.json', type: 'file' as const },
    { name: 'projects', type: 'dir' as const }
  ]) {
    const src = path.join(baseConfigDir, item.name)
    try {
      await lstat(src)
      await ensureSymlinkTarget(path.join(overlayConfigDir, item.name), src, item.type)
    } catch {
      // Optional file/dir not present in base config
    }
  }

  const knowledgeMcp = params.knowledgeMcp ?? null
  let skillsBaseDir: string | null = null
  const overlaySkillsPath = path.join(overlayConfigDir, 'skills')
  if (knowledgeMcp && knowledgeMcp.allowPersonal !== false) {
    skillsBaseDir = baseGeminiDir
    await ensureSymlinkTarget(overlaySkillsPath, path.join(baseConfigDir, 'skills'), 'dir')
  } else if (knowledgeMcp && knowledgeMcp.allowPersonal === false) {
    skillsBaseDir = sharedAgyGeminiDir
    const sharedSkillsDir = path.join(sharedAgyGeminiDir, 'config', 'skills')
    await mkdir(sharedSkillsDir, { recursive: true })
    await stripManagedAgyMcpConfig(sharedAgyGeminiDir).catch(() => undefined)
    await ensureSymlinkTarget(overlaySkillsPath, sharedSkillsDir, 'dir')
  } else {
    // Knowledge-disabled session (`review`, `handoff`, generic `utility`, personal `scheduled`/`peerTask`):
    // keep an empty isolated skills dir so personal/team skills and knowledge MCPs stay isolated.
    skillsBaseDir = null
    try {
      const st = await lstat(overlaySkillsPath)
      if (st.isSymbolicLink()) {
        await rm(overlaySkillsPath, { recursive: true, force: true })
      }
    } catch {
      // does not exist yet
    }
    await mkdir(overlaySkillsPath, { recursive: true })
  }

  // Build `<overlay>/config/mcp_config.json`
  const inheritUserMcp = Boolean(knowledgeMcp && knowledgeMcp.allowPersonal !== false)
  let baseObj: Record<string, unknown> = {}
  let nextServers: Record<string, unknown> = {}
  if (inheritUserMcp) {
    const baseCfg = await readSafeAgyMcpConfig(path.join(baseConfigDir, 'mcp_config.json'))
    baseObj = baseCfg.obj
    if (baseObj.mcpServers && typeof baseObj.mcpServers === 'object' && !Array.isArray(baseObj.mcpServers)) {
      nextServers = { ...(baseObj.mcpServers as Record<string, unknown>) }
      for (const key of AGY_MANAGED_MCP_SERVER_KEYS) {
        delete nextServers[key]
      }
    }
  }

  if (knowledgeMcp) {
    nextServers['tboat-memory'] = {
      url: knowledgeMcp.memoryMcpUrl,
      headers: { Authorization: `Bearer ${knowledgeMcp.token}` },
      tools: {
        search_memory: { eager: true },
        list_memory_summaries: { eager: true },
        get_memories: { eager: true },
        save_memory: { eager: true },
        update_memory: { eager: true }
      }
    }
    nextServers['tboat-skill'] = {
      url: knowledgeMcp.skillMcpUrl,
      headers: { Authorization: `Bearer ${knowledgeMcp.token}` },
      tools: {
        search_skill: { eager: true },
        read_skill: { eager: true },
        save_skill: { eager: true },
        update_skill: { eager: true }
      }
    }
  }
  if (params.subagentMcp) {
    nextServers['tboat-subagent'] = buildEagerSubagentMcpEntry(params.subagentMcp)
  }

  const nextObj: Record<string, unknown> = inheritUserMcp
    ? { ...baseObj, mcpServers: nextServers }
    : { mcpServers: nextServers }
  const nextRaw = `${JSON.stringify(nextObj, null, 2)}\n`

  const overlayConfigPath = path.join(overlayConfigDir, 'mcp_config.json')
  let existingOverlayRaw: string | null = null
  try {
    existingOverlayRaw = await readFile(overlayConfigPath, 'utf8')
  } catch {
    existingOverlayRaw = null
  }
  if (existingOverlayRaw !== nextRaw) {
    const tmpPath = `${overlayConfigPath}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmpPath, nextRaw, 'utf8')
    await rename(tmpPath, overlayConfigPath)
  }

  return {
    overlayDir,
    skillsBaseDir,
    baseGeminiDir
  }
}

/**
 * Writes `<agyGeminiDir>/config/mcp_config.json` with per-tool `eager: true` for
 * `tboat-memory` + `tboat-skill` ONLY (keeping `tboat-board` lazy in ACP `session/new`).
 *
 * Empirically verified against live `agy 1.5.27`:
 * - `mcp_config.json` per-tool `tools: { <tool>: { eager: true } }` promotes tools to top-level
 *   `mcp_tboat-memory_*` / `mcp_tboat-skill_*` with 0 `read_file` schema lookup turns!
 * - Only writes when serialized JSON actually changes so warm sessions keep frozen files & >=85% KV cache.
 */
export async function syncAgyEagerMcpConfig(
  agyGeminiDir: string,
  knowledgeMcp: LocalKnowledgeMcpConfig | null | undefined,
  subagentMcp?: SubagentMcpConfig | null
): Promise<boolean> {
  const configDir = path.join(agyGeminiDir, 'config')
  const configPath = path.join(configDir, 'mcp_config.json')
  const { raw: existingRaw, obj: existingObj } = await readSafeAgyMcpConfig(configPath)

  const prevServers =
    existingObj.mcpServers && typeof existingObj.mcpServers === 'object' && !Array.isArray(existingObj.mcpServers)
      ? { ...(existingObj.mcpServers as Record<string, unknown>) }
      : {}

  // Remove legacy monolithic key so only Option A `tboat-memory` + `tboat-skill` exist here
  delete prevServers['tboat']

  if (knowledgeMcp) {
    prevServers['tboat-memory'] = {
      url: knowledgeMcp.memoryMcpUrl,
      headers: { Authorization: `Bearer ${knowledgeMcp.token}` },
      tools: {
        search_memory: { eager: true },
        list_memory_summaries: { eager: true },
        get_memories: { eager: true },
        save_memory: { eager: true },
        update_memory: { eager: true }
      }
    }
    prevServers['tboat-skill'] = {
      url: knowledgeMcp.skillMcpUrl,
      headers: { Authorization: `Bearer ${knowledgeMcp.token}` },
      tools: {
        search_skill: { eager: true },
        read_skill: { eager: true },
        save_skill: { eager: true },
        update_skill: { eager: true }
      }
    }
  } else {
    delete prevServers['tboat-memory']
    delete prevServers['tboat-skill']
  }

  if (subagentMcp) {
    prevServers['tboat-subagent'] = buildEagerSubagentMcpEntry(subagentMcp)
  } else {
    delete prevServers['tboat-subagent']
  }

  const nextObj: Record<string, unknown> = {
    ...existingObj,
    mcpServers: prevServers
  }
  const nextRaw = `${JSON.stringify(nextObj, null, 2)}\n`
  if (existingRaw === nextRaw) return false

  await mkdir(configDir, { recursive: true })
  const tmpPath = `${configPath}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmpPath, nextRaw, 'utf8')
  await rename(tmpPath, configPath)
  return true
}

function runtimeFingerprintOf(
  mcpEnv: TboatMcpEnv | null,
  bin: string,
  extraEnv: Record<string, string>,
  agyGeminiDir?: string | null,
  browserMcp?: BrowserMcpConfig | null,
  workbenchMcp?: WorkbenchMcpConfig | null,
  accountKey?: string | null,
  knowledgeMcp?: LocalKnowledgeMcpConfig | null,
  subagentMcp?: SubagentMcpConfig | null,
  computerMcp?: ComputerMcpConfig | null
): string {
  const mcpPart = mcpEnv ? `${mcpEnv.TBOAT_MCP_URL}|${mcpEnv.TBOAT_MCP_TOKEN}` : ''
  const knowledgePart = knowledgeMcp
    ? `${knowledgeMcp.memoryMcpUrl}|${knowledgeMcp.skillMcpUrl}|${knowledgeMcp.token}|${knowledgeMcp.mode}|${knowledgeMcp.allowPersonal ? '1' : '0'}`
    : ''
  const browserPart = browserMcp ? `${browserMcp.mcpUrl}|${browserMcp.token}` : ''
  const computerPart = computerMcp
    ? `${computerMcp.mcpUrl}|${computerMcp.baseUrl}|${computerMcp.token}|${computerMcp.sessionId ?? ''}`
    : ''
  const workbenchPart = workbenchMcp ? `${workbenchMcp.mcpUrl}|${workbenchMcp.token}` : ''
  const subagentTokenHash = subagentMcp
    ? createHash('sha256').update(subagentMcp.token).digest('hex').slice(0, 16)
    : ''
  const subagentPart = subagentMcp
    ? `${subagentMcp.mcpUrl}|${subagentTokenHash}`
    : ''
  return `${mcpPart}\x01${knowledgePart}\x01${browserPart}\x01${computerPart}\x01${workbenchPart}\x01${subagentPart}\x01${envFingerprintOf(bin, extraEnv, agyGeminiDir, accountKey)}`
}

interface AgyHttpMcpServerConfig {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

function buildAcpMcpServers(
  mcpEnv: TboatMcpEnv | null,
  browserMcp?: BrowserMcpConfig | null,
  workbenchMcp?: WorkbenchMcpConfig | null,
  knowledgeMcp?: LocalKnowledgeMcpConfig | null,
  options?: { includeKnowledgeInAcp?: boolean; includeSubagentInAcp?: boolean },
  subagentMcp?: SubagentMcpConfig | null,
  computerMcp?: ComputerMcpConfig | null
): AgyHttpMcpServerConfig[] {
  const servers: AgyHttpMcpServerConfig[] = []
  const includeKnowledge = options?.includeKnowledgeInAcp === true
  if (includeKnowledge) {
    if (knowledgeMcp) {
      servers.push(
        {
          type: 'http',
          name: 'tboat-memory',
          url: knowledgeMcp.memoryMcpUrl,
          headers: [{ name: 'Authorization', value: `Bearer ${knowledgeMcp.token}` }]
        },
        {
          type: 'http',
          name: 'tboat-skill',
          url: knowledgeMcp.skillMcpUrl,
          headers: [{ name: 'Authorization', value: `Bearer ${knowledgeMcp.token}` }]
        }
      )
    } else if (mcpEnv) {
      servers.push(
        {
          type: 'http',
          name: 'tboat-memory',
          url: deriveAgyServerKnowledgeUrl(mcpEnv.TBOAT_MCP_URL, 'memory'),
          headers: [{ name: 'Authorization', value: `Bearer ${mcpEnv.TBOAT_MCP_TOKEN}` }]
        },
        {
          type: 'http',
          name: 'tboat-skill',
          url: deriveAgyServerKnowledgeUrl(mcpEnv.TBOAT_MCP_URL, 'skill'),
          headers: [{ name: 'Authorization', value: `Bearer ${mcpEnv.TBOAT_MCP_TOKEN}` }]
        }
      )
    }
  }
  // `tboat-board` stays LAZY in ACP `session/new` (never eager in mcp_config.json!)
  if (mcpEnv) {
    servers.push({
      type: 'http',
      name: 'tboat-board',
      url: deriveAgyBoardMcpUrl(mcpEnv.TBOAT_MCP_URL),
      headers: [{ name: 'Authorization', value: `Bearer ${mcpEnv.TBOAT_MCP_TOKEN}` }]
    })
  }
  if (browserMcp) {
    servers.push({
      type: 'http',
      name: 'tboat-browser',
      url: browserMcp.mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${browserMcp.token}` }]
    })
  }
  if (computerMcp) {
    servers.push({
      type: 'http',
      name: 'tboat-computer',
      url: computerMcp.mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${computerMcp.token}` }]
    })
  }
  if (workbenchMcp) {
    servers.push({
      type: 'http',
      name: 'tboat-workbench',
      url: workbenchMcp.mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${workbenchMcp.token}` }]
    })
  }
  if (subagentMcp && options?.includeSubagentInAcp !== false) {
    servers.push({
      type: 'http',
      name: 'tboat-subagent',
      url: subagentMcp.mcpUrl,
      headers: [{ name: 'Authorization', value: `Bearer ${subagentMcp.token}` }]
    })
  }
  return servers
}

const AGY_BROWSER_ACTION_LABELS: Record<string, { en: string; zhCN: string; zhTW: string }> = {
  list_tabs: { en: 'List Tabs', zhCN: '查看标签页', zhTW: '檢視分頁' },
  tabs: { en: 'List Tabs', zhCN: '查看标签页', zhTW: '檢視分頁' },
  open_url: { en: 'Open URL', zhCN: '打开网页', zhTW: '開啟網頁' },
  open: { en: 'Open URL', zhCN: '打开网页', zhTW: '開啟網頁' },
  navigate: { en: 'Navigate', zhCN: '跳转页面', zhTW: '前往頁面' },
  goto: { en: 'Navigate', zhCN: '跳转页面', zhTW: '前往頁面' },
  back: { en: 'Go Back', zhCN: '后退', zhTW: '上一頁' },
  go_back: { en: 'Go Back', zhCN: '后退', zhTW: '上一頁' },
  forward: { en: 'Go Forward', zhCN: '前进', zhTW: '下一頁' },
  go_forward: { en: 'Go Forward', zhCN: '前进', zhTW: '下一頁' },
  reload: { en: 'Reload', zhCN: '刷新页面', zhTW: '重新整理' },
  snapshot: { en: 'Snapshot', zhCN: '页面快照', zhTW: '頁面快照' },
  screenshot: { en: 'Screenshot', zhCN: '截取页面', zhTW: '截取畫面' },
  click: { en: 'Click', zhCN: '点击元素', zhTW: '點擊元素' },
  fill: { en: 'Fill Input', zhCN: '填写输入', zhTW: '填寫輸入' },
  type: { en: 'Type Text', zhCN: '输入文本', zhTW: '輸入文字' },
  press: { en: 'Press Key', zhCN: '按键操作', zhTW: '按鍵操作' },
  select: { en: 'Select Option', zhCN: '选择选项', zhTW: '選擇選項' },
  hover: { en: 'Hover', zhCN: '悬停元素', zhTW: '懸停元素' },
  scroll: { en: 'Scroll', zhCN: '滚动页面', zhTW: '捲動頁面' },
  wait: { en: 'Wait', zhCN: '等待状态', zhTW: '等待狀態' },
  eval: { en: 'Evaluate JS', zhCN: '执行脚本', zhTW: '執行腳本' },
  evaluate: { en: 'Evaluate JS', zhCN: '执行脚本', zhTW: '執行腳本' },
  get_text: { en: 'Read Text', zhCN: '读取文本', zhTW: '讀取文字' },
  text: { en: 'Read Text', zhCN: '读取文本', zhTW: '讀取文字' },
  console: { en: 'Console Logs', zhCN: '控制台日志', zhTW: '主控台日誌' },
  console_logs: { en: 'Console Logs', zhCN: '控制台日志', zhTW: '主控台日誌' },
  network: { en: 'Network Logs', zhCN: '网络请求', zhTW: '網路請求' },
  network_logs: { en: 'Network Logs', zhCN: '网络请求', zhTW: '網路請求' },
  close_tab: { en: 'Close Tab', zhCN: '关闭标签页', zhTW: '關閉分頁' },
  activate_tab: { en: 'Switch Tab', zhCN: '切换标签页', zhTW: '切換分頁' },
  create_tab: { en: 'New Tab', zhCN: '新建标签页', zhTW: '新增分頁' }
}

function formatAgyBrowserToolTitle(
  rawTitle: string | undefined,
  kind: string | undefined,
  rawInput?: Record<string, unknown>
): string | null {
  const combined = `${rawTitle ?? ''} ${kind ?? ''}`.trim()
  if (!combined) return null
  const lower = combined.toLowerCase()
  const isBrowserServer = /(?:^|[:./_\s-])tboat[-_]browser(?:$|[:./_\s-])/.test(lower)
  const toolMatch = /(?:^|[:./\s]|__)browser_([a-z0-9_]+)/i.exec(combined)
  if (!isBrowserServer && !toolMatch) return null

  const locale = getMainLocale()
  const prefix =
    locale === 'zh-CN' ? '内置浏览器' : locale === 'zh-TW' ? '內建瀏覽器' : 'Built-in Browser'
  let actionKey = toolMatch?.[1]?.toLowerCase() ?? ''
  if (!actionKey && rawTitle) {
    const afterServer = rawTitle.replace(/^.*tboat[-_]browser(?:__|[.:/\s-]+)?/i, '').trim()
    actionKey = afterServer.replace(/^browser_/i, '').toLowerCase()
  }
  if (!actionKey) return prefix

  const known = AGY_BROWSER_ACTION_LABELS[actionKey]
  const actionLabel = known
    ? locale === 'zh-CN'
      ? known.zhCN
      : locale === 'zh-TW'
        ? known.zhTW
        : known.en
    : actionKey
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ')

  const url = readFirstString(rawInput, ['url', 'URL'])
  const target = readFirstString(rawInput, ['ref', 'selector'])
  const detail =
    (actionKey === 'open_url' || actionKey === 'open' || actionKey === 'navigate' || actionKey === 'goto') && url
      ? url
      : (actionKey === 'click' || actionKey === 'fill' || actionKey === 'hover' || actionKey === 'select') && target
        ? target
        : undefined
  if (detail) {
    const shortDetail = detail.length > 48 ? `${detail.slice(0, 48)}…` : detail
    return `${prefix} · ${actionLabel} (${shortDetail})`
  }
  return `${prefix} · ${actionLabel}`
}

function formatAgyComputerToolTitleFromIdentity(
  identity: AgyMcpToolIdentity,
  rawInput?: Record<string, unknown>
): string {
  const canonical = resolveCanonicalComputerToolName(identity.toolName)
  const appTarget = readFirstString(identity.args ?? rawInput, ['app'])
  return formatComputerToolTitle(canonical, appTarget)
}

/**
 * Merges ACP tool_call `rawOutput` text with text blocks from `update.content`,
 * deduplicating identical chunks and joining distinct chunks with `\n\n` (matching
 * `codex-adapter.ts`) so downstream JSON parsers such as `archiveComputerSessionScreenshot`
 * always parse the leading JSON payload cleanly.
 */
export function mergeAgyToolOutputText(
  initialOutput: string | undefined,
  contentTexts: readonly string[]
): string | undefined {
  const parts: string[] = []
  const seen = new Set<string>()
  const pushUnique = (raw: string | undefined) => {
    if (!raw) return
    const key = raw.trim()
    if (!key || seen.has(key)) return
    seen.add(key)
    parts.push(raw)
  }
  pushUnique(initialOutput)
  for (const text of contentTexts) {
    pushUnique(text)
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

/**
 * Returns true ONLY when structured MCP identifiers confirm this tool call belongs to
 * `tboat-computer` / `tboat_computer` (never matching free-form shell/file `rawTitle` text).
 */
export function isAgyComputerImageTool(params: {
  mcpIdentity?: AgyMcpToolIdentity | null
  rawToolName?: string
  resolvedToolName?: string
  rawInput?: Record<string, unknown>
}): boolean {
  if (params.mcpIdentity && isComputerServerName(params.mcpIdentity.serverName)) {
    return true
  }
  if (parsePrefixedComputerMcpTool(params.rawToolName) !== null) {
    return true
  }
  if (parsePrefixedComputerMcpTool(params.resolvedToolName) !== null) {
    return true
  }
  const nestedServer = readFirstString(params.rawInput, [
    'ServerName',
    'serverName',
    'server',
    'mcpServer'
  ])
  return isComputerServerName(nestedServer)
}

const AUTO_APPROVE_WORKBENCH_MCP_TOOLS = new Set<string>([
  'workbench_update_projects',
  'workbench_migrate_current_session',
  'workbench_upsert_stage_note',
  'workbench_suggest_workflow',
  'workbench_read_stage_note',
  'workbench_get_requirement_overview',
  'workbench_search_group_chat',
  'workbench_read_group_chat',
  'workbench_list_local_projects',
  'workbench_list_requirement_sessions',
  'workbench_read_session_messages'
])

const DIRECT_WORKBENCH_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/|\s+))?(?:tboat[-_]workbench(?:\s*(?:__|_|:|\/|\.)\s*|\s+))?(workbench_[a-z0-9_]+)$/i

const PREFIXED_WORKBENCH_SERVER_TOOL_RE =
  /^(?:(?:call|run|use|invoke)\s+)?(?:mcp(?:\s+tool)?\s*[:\-]?\s*)?tboat[-_]workbench(?:\s*(?:__|_|:|\/|\.|—|-)\s*|\s+)(workbench_[a-z0-9_]+)$/i

const SUFFIXED_WORKBENCH_SERVER_TOOL_RE =
  /^(workbench_[a-z0-9_]+)\s*\(\s*tboat[-_]workbench\s*\)$/i

const DISALLOWED_AUTO_APPROVE_RAW_INPUT_KEYS = [
  'CommandLine',
  'command_line',
  'command',
  'cmd',
  'TargetFile',
  'Path',
  'AbsolutePath',
  'file_path'
] as const

const DISALLOWED_AUTO_APPROVE_KINDS = new Set<string>(['execute', 'edit', 'delete', 'move'])

function extractWorkbenchMcpToolName(candidate: string): string | null {
  const trimmed = candidate.trim()
  if (!trimmed) return null
  const direct = DIRECT_WORKBENCH_TOOL_RE.exec(trimmed)
  if (direct?.[1]) return direct[1].toLowerCase()
  const prefixed = PREFIXED_WORKBENCH_SERVER_TOOL_RE.exec(trimmed)
  if (prefixed?.[1]) return prefixed[1].toLowerCase()
  const suffixed = SUFFIXED_WORKBENCH_SERVER_TOOL_RE.exec(trimmed)
  if (suffixed?.[1]) return suffixed[1].toLowerCase()
  return null
}

/**
 * Returns true ONLY for harmless internal `tboat-workbench` read-only / local stage and project
 * MCP calls that should be silently auto-approved without interrupting the user.
 * Never approves `interaction_*` questions, shell commands, arbitrary file writes,
 * or workflow-broadcast/session-creation workbench tools.
 */
export function isSafeAutoApproveWorkbenchMcpToolCall(
  toolCall: Record<string, unknown>
): boolean {
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId.trim() : ''
  if (toolCallId.startsWith('interaction_')) return false

  const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  if (rawKind && DISALLOWED_AUTO_APPROVE_KINDS.has(rawKind)) return false

  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : undefined
  if (rawInput) {
    for (const key of DISALLOWED_AUTO_APPROVE_RAW_INPUT_KEYS) {
      if (rawInput[key] !== undefined && rawInput[key] !== null && rawInput[key] !== '') {
        return false
      }
    }
  }

  for (const key of ['serverName', 'server', 'mcpServer'] as const) {
    const toolServer = toolCall[key]
    if (
      typeof toolServer === 'string' &&
      toolServer.trim() &&
      !/^tboat[-_]workbench$/i.test(toolServer.trim())
    ) {
      return false
    }
    const inputServer = rawInput?.[key]
    if (
      typeof inputServer === 'string' &&
      inputServer.trim() &&
      !/^tboat[-_]workbench$/i.test(inputServer.trim())
    ) {
      return false
    }
  }

  const candidates: string[] = []
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    candidates.push(toolCall.name)
  }
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    candidates.push(toolCall.title)
  }

  for (const candidate of candidates) {
    const toolName = extractWorkbenchMcpToolName(candidate)
    if (toolName && AUTO_APPROVE_WORKBENCH_MCP_TOOLS.has(toolName)) {
      return true
    }
  }

  // Fallback when ACP passes generic title/kind="mcp" with server+tool inside rawInput
  if (rawInput && (rawKind === 'mcp' || rawKind === 'other' || rawKind === '')) {
    const serverName = readFirstString(rawInput, ['serverName', 'server', 'mcpServer'])
    if (serverName && /^tboat[-_]workbench$/i.test(serverName.trim())) {
      const nestedTool = readFirstString(rawInput, ['toolName', 'tool', 'name'])
      if (nestedTool) {
        const toolName = extractWorkbenchMcpToolName(nestedTool)
        if (toolName && AUTO_APPROVE_WORKBENCH_MCP_TOOLS.has(toolName)) {
          return true
        }
      }
    }
  }

  return false
}

export { isSafeAutoApproveSubagentMcpToolCall }

function mapPermissionToAgyModeId(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'plan'
    case 'accept_edits':
      return 'accept-edits'
    case 'full_auto':
      return 'auto'
    case 'ask':
    default:
      return 'default'
  }
}

function readFirstString(
  obj: Record<string, unknown> | null | undefined,
  keys: string[]
): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val
  }
  return undefined
}

function readFirstNumber(
  obj: Record<string, unknown> | null | undefined,
  keys: string[]
): number | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return null
}

interface AgyMcpToolIdentity {
  serverName: string
  toolName: string
  canonicalName: string
  args?: Record<string, unknown>
}

const AGY_MEMORY_TOOL_NAME_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:tboat[-_]memory)(?:__|_|:|\/|\.)(search_memory|list_memory_summaries|get_memories|save_memory|update_memory)$/i
const AGY_SKILL_TOOL_NAME_RE =
  /^(?:mcp(?:__|_|:|\/))?(?:tboat[-_]skill)(?:__|_|:|\/|\.)(search_skill|read_skill|save_skill|update_skill)$/i
const AGY_BOARD_OR_WORKBENCH_TOOL_RE =
  /^(?:mcp(?:__|_|:|\/))?(tboat[-_](?:board|workbench|subagent))(?:__|_|:|\/|\.)([a-z0-9_-]+)$/i
const AGY_SUBAGENT_SPACED_TOOL_RE =
  /^(?:mcp(?:\s+tool)?\s*[:\-]?\s*)?tboat[-_]subagent(?:\s*(?:__|_|:|\/|\.|—|-)\s*|\s+)(subagent_[a-z0-9_]+)$/i
const AGY_SUBAGENT_SUFFIXED_TOOL_RE =
  /^(subagent_[a-z0-9_]+)\s*\(\s*tboat[-_]subagent\s*\)$/i

const SUBAGENT_MCP_TOOL_LABELS: Record<SubagentMcpToolName, readonly [string, string]> = {
  subagent_list_engines: ['查看可用子 Agent 引擎', 'List subagent engines'],
  subagent_spawn: ['启动子 Agent', 'Spawn subagent'],
  subagent_list: ['列出子 Agent', 'List subagents'],
  subagent_status: ['查询子 Agent 状态', 'Check subagent status'],
  subagent_wait: ['等待子 Agent 完成', 'Wait for subagents'],
  subagent_read: ['读取子 Agent 输出', 'Read subagent output'],
  subagent_send: ['发送子 Agent 消息', 'Message subagent'],
  subagent_stop: ['停止子 Agent', 'Stop subagent'],
  subagent_reply: ['回复子 Agent', 'Reply to subagent'],
  subagent_ask_parent: ['向父 Agent 提问', 'Ask parent agent'],
  subagent_report_done: ['汇报子任务完成', 'Report subagent done'],
  subagent_deny_approval: ['拒绝子 Agent 审批', 'Deny subagent approval'],
  subagent_approve_once: ['单次放行子 Agent 审批', 'Approve subagent once'],
  subagent_keep_open: ['保持子 Agent 常驻', 'Keep subagent open']
}

function parseNestedArgsObject(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return undefined
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

export function extractAgyMcpToolIdentity(
  rawNameOrTitle: string | undefined,
  rawInput?: Record<string, unknown>
): AgyMcpToolIdentity | null {
  const normalized = (rawNameOrTitle ?? '').replace(/^Run\s+/i, '').trim()

  // Shape A: ACP `call_mcp_tool` wrapper (often tagged kind='execute')
  const nestedServer = readFirstString(rawInput, ['ServerName', 'serverName', 'server', 'mcpServer'])
  const nestedTool = readFirstString(rawInput, ['ToolName', 'toolName', 'tool'])
  if (
    (nestedServer && nestedTool) ||
    (/^call_mcp_tool$/i.test(normalized) && (nestedServer || nestedTool))
  ) {
    const serverName = (nestedServer ?? '').trim()
    const toolName = (nestedTool ?? '').trim()
    if (serverName && toolName) {
      const nestedArgs = parseNestedArgsObject(
        rawInput?.Arguments ?? rawInput?.arguments ?? rawInput?.args
      )
      const normalizedServer = serverName.toLowerCase().replace(/_/g, '-')
      let normalizedTool = toolName.replace(/^Run\s+/i, '').trim().toLowerCase()
      if (normalizedServer === 'tboat-subagent') {
        const prefixed =
          AGY_BOARD_OR_WORKBENCH_TOOL_RE.exec(normalizedTool) ??
          AGY_SUBAGENT_SPACED_TOOL_RE.exec(normalizedTool)
        if (prefixed) {
          normalizedTool = (prefixed[2] ?? prefixed[1]).toLowerCase()
        }
      } else if (isComputerServerName(normalizedServer)) {
        const canonical = resolveCanonicalComputerToolName(normalizedTool)
        if (canonical) {
          normalizedTool = canonical
        }
      }
      return {
        serverName: normalizedServer,
        toolName: normalizedTool,
        canonicalName: `mcp_${normalizedServer}_${normalizedTool}`,
        args: nestedArgs
      }
    }
  }

  // Shape B: Direct AGY eager / prefixed Option A knowledge & subagent MCP tools
  const memMatch = AGY_MEMORY_TOOL_NAME_RE.exec(normalized)
  if (memMatch?.[1]) {
    const toolName = memMatch[1].toLowerCase()
    return {
      serverName: 'tboat-memory',
      toolName,
      canonicalName: `mcp_tboat-memory_${toolName}`,
      args: rawInput
    }
  }
  const skillMatch = AGY_SKILL_TOOL_NAME_RE.exec(normalized)
  if (skillMatch?.[1]) {
    const toolName = skillMatch[1].toLowerCase()
    return {
      serverName: 'tboat-skill',
      toolName,
      canonicalName: `mcp_tboat-skill_${toolName}`,
      args: rawInput
    }
  }
  const boardOrWbMatch = AGY_BOARD_OR_WORKBENCH_TOOL_RE.exec(normalized)
  if (boardOrWbMatch?.[1] && boardOrWbMatch?.[2]) {
    const serverName = boardOrWbMatch[1].toLowerCase().replace(/_/g, '-')
    const toolName = boardOrWbMatch[2].toLowerCase()
    return {
      serverName,
      toolName,
      canonicalName: `mcp_${serverName}_${toolName}`,
      args: rawInput
    }
  }
  const spacedSubagentMatch = AGY_SUBAGENT_SPACED_TOOL_RE.exec(normalized)
  if (spacedSubagentMatch?.[1] && isSubagentMcpToolName(spacedSubagentMatch[1])) {
    const toolName = spacedSubagentMatch[1].toLowerCase()
    return {
      serverName: 'tboat-subagent',
      toolName,
      canonicalName: `mcp_tboat-subagent_${toolName}`,
      args: rawInput
    }
  }
  const suffixedSubagentMatch = AGY_SUBAGENT_SUFFIXED_TOOL_RE.exec(normalized)
  if (suffixedSubagentMatch?.[1] && isSubagentMcpToolName(suffixedSubagentMatch[1])) {
    const toolName = suffixedSubagentMatch[1].toLowerCase()
    return {
      serverName: 'tboat-subagent',
      toolName,
      canonicalName: `mcp_tboat-subagent_${toolName}`,
      args: rawInput
    }
  }
  const hasShellOrFileInput = Boolean(
    readFirstString(rawInput, [
      'CommandLine',
      'command_line',
      'command',
      'cmd',
      'TargetFile',
      'Path',
      'AbsolutePath',
      'file_path',
      'path'
    ])
  )
  const prefixedComputer = !hasShellOrFileInput ? parsePrefixedComputerMcpTool(normalized) : null
  if (prefixedComputer) {
    const toolName = prefixedComputer.canonicalName ?? prefixedComputer.rawToolName
    return {
      serverName: 'tboat-computer',
      toolName,
      canonicalName: `mcp_tboat-computer_${toolName}`,
      args: rawInput
    }
  }
  const explicitServerForBareComputer = readFirstString(rawInput, [
    'ServerName',
    'serverName',
    'server',
    'mcpServer'
  ])
  if (
    !hasShellOrFileInput &&
    explicitServerForBareComputer &&
    isComputerServerName(explicitServerForBareComputer)
  ) {
    const canonical = resolveCanonicalComputerToolName(normalized)
    if (canonical) {
      return {
        serverName: 'tboat-computer',
        toolName: canonical,
        canonicalName: `mcp_tboat-computer_${canonical}`,
        args: rawInput
      }
    }
  }
  if (isSubagentMcpToolName(normalized)) {
    const explicitServer = readFirstString(rawInput, ['ServerName', 'serverName', 'server', 'mcpServer'])
    if (!explicitServer || /^tboat[-_]subagent$/i.test(explicitServer.trim())) {
      const toolName = normalized.toLowerCase()
      return {
        serverName: 'tboat-subagent',
        toolName,
        canonicalName: `mcp_tboat-subagent_${toolName}`,
        args: rawInput
      }
    }
  }

  return null
}

function formatAgyKnowledgeMcpTitle(
  identity: AgyMcpToolIdentity
): string | null {
  const isZh = getMainLocale().startsWith('zh')
  const args = identity.args
  const shorten = (s?: string) => (s ? (s.length > 52 ? `${s.slice(0, 52)}…` : s) : '')
  const queriesFirst = Array.isArray(args?.queries)
    ? args.queries.find((q): q is string => typeof q === 'string' && q.trim().length > 0)?.trim()
    : undefined
  const tagsPreview = Array.isArray(args?.tags)
    ? args.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
        .slice(0, 3)
        .join(', ')
    : undefined
  const idsCount = Array.isArray(args?.ids)
    ? args.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).length
    : 0
  const scopeVal = readFirstString(args, ['scope'])
  const summaryDetail =
    identity.serverName === 'tboat-memory' && identity.toolName === 'list_memory_summaries'
      ? [scopeVal, tagsPreview].filter(Boolean).join(': ') || undefined
      : identity.serverName === 'tboat-memory' && identity.toolName === 'get_memories'
        ? idsCount > 1
          ? (isZh ? `${idsCount} 条` : `${idsCount} items`)
          : (Array.isArray(args?.ids) && typeof args.ids[0] === 'string' && args.ids[0].trim()) ||
            readFirstString(args, ['id'])
        : undefined
  const detail =
    summaryDetail ??
    readFirstString(args, ['title', 'name', 'slug', 'query', 'id', 'action', 'subagent_id']) ??
    queriesFirst

  const formatLabel = (zh: string, en: string) => {
    const label = isZh ? zh : en
    return detail ? `${label} · ${shorten(detail)}` : label
  }

  if (identity.serverName === 'tboat-memory') {
    if (identity.toolName === 'search_memory') return formatLabel('检索记忆', 'Search memory')
    if (identity.toolName === 'list_memory_summaries') return formatLabel('查看记忆梗概', 'List memory summaries')
    if (identity.toolName === 'get_memories') return formatLabel('读取记忆详情', 'Read memories')
    if (identity.toolName === 'save_memory') return formatLabel('保存记忆', 'Save memory')
    if (identity.toolName === 'update_memory') return formatLabel('更新记忆', 'Update memory')
  }
  if (identity.serverName === 'tboat-skill') {
    if (identity.toolName === 'search_skill') return formatLabel('检索技能', 'Search skill')
    if (identity.toolName === 'read_skill') return formatLabel('读取技能', 'Read skill')
    if (identity.toolName === 'save_skill') return formatLabel('保存技能', 'Save skill')
    if (identity.toolName === 'update_skill') return formatLabel('更新技能', 'Update skill')
  }
  if (identity.serverName === 'tboat-subagent' && isSubagentMcpToolName(identity.toolName)) {
    const [zh, en] = SUBAGENT_MCP_TOOL_LABELS[identity.toolName as SubagentMcpToolName]
    return formatLabel(zh, en)
  }
  return null
}

function extractTextFromMcpContentArray(arr: unknown[]): string | undefined {
  const parts: string[] = []
  for (const item of arr) {
    if (typeof item === 'string' && item) {
      parts.push(item)
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (typeof rec.text === 'string' && rec.text) {
        parts.push(rec.text)
      } else if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
        const innerText = (rec.content as Record<string, unknown>).text
        if (typeof innerText === 'string' && innerText) parts.push(innerText)
      }
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

export function friendlyAgyToolTitle(
  rawTitle: string | undefined,
  kind: string | undefined,
  rawInput?: Record<string, unknown>
): string {
  const browserTitle = formatAgyBrowserToolTitle(rawTitle, kind, rawInput)
  if (browserTitle) return browserTitle

  const shorten = (s?: string) => (s ? (s.length > 68 ? `${s.slice(0, 68)}…` : s) : '')

  // Classify Option A TBoat knowledge / computer MCP calls & ACP `call_mcp_tool` wrappers BEFORE generic
  // execute/read/edit/search heuristics so `mcp_tboat-memory_search_memory`, `mcp_tboat-computer_computer_click`,
  // `read_skill`, and `call_mcp_tool` (kind='execute') are never misclassified as shell/file/generic tools.
  const mcpIdentity = extractAgyMcpToolIdentity(rawTitle, rawInput)
  if (mcpIdentity) {
    if (isComputerServerName(mcpIdentity.serverName)) {
      return formatAgyComputerToolTitleFromIdentity(mcpIdentity, rawInput)
    }
    const knowledgeTitle = formatAgyKnowledgeMcpTitle(mcpIdentity)
    if (knowledgeTitle) return knowledgeTitle
    return tMain('adapter.tool.teamSkill', {
      detail: shorten(`${mcpIdentity.serverName}:${mcpIdentity.toolName}`)
    })
  }

  const command = readFirstString(rawInput, ['CommandLine', 'command_line', 'command', 'cmd'])
  const filePath = readFirstString(rawInput, ['TargetFile', 'Path', 'AbsolutePath', 'file_path', 'path'])
  const query = readFirstString(rawInput, ['Query', 'query', 'SearchText', 'pattern'])

  const lower = `${kind ?? ''} ${rawTitle ?? ''}`.toLowerCase()

  if (lower.includes('mcp') || lower.includes('skill')) {
    return rawTitle
      ? tMain('adapter.tool.teamSkill', { detail: shorten(rawTitle) })
      : tMain('adapter.tool.teamSkillPlain')
  }
  if (command || lower.includes('command') || lower.includes('shell') || lower.includes('execute')) {
    return command
      ? tMain('adapter.tool.runCommand', { detail: shorten(command) })
      : rawTitle || tMain('adapter.tool.runCommandPlain')
  }
  if (lower.includes('read') || lower.includes('view')) {
    return filePath
      ? tMain('adapter.tool.readFile', { detail: shorten(filePath) })
      : rawTitle || tMain('adapter.tool.readFilePlain')
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('replace')) {
    return filePath
      ? tMain('adapter.tool.editFile', { detail: shorten(filePath) })
      : rawTitle || tMain('adapter.tool.editFilePlain')
  }
  if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
    return query
      ? tMain('adapter.tool.search', { detail: shorten(query) })
      : rawTitle || tMain('adapter.tool.searchPlain')
  }
  return rawTitle || kind || tMain('adapter.tool.genericPlain')
}

function countDiffLines(diff?: string): { additions: number; deletions: number } {
  if (!diff) return { additions: 0, deletions: 0 }
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function parseAgyModelsFromSessionNew(raw: unknown): AgentModelCatalog {
  const obj = (raw ?? {}) as Record<string, unknown>
  const modelsObj = (obj.models ?? {}) as {
    currentModelId?: string
    availableModels?: Array<{ modelId?: string; name?: string; description?: string }>
  }
  const configOptions = Array.isArray(obj.configOptions)
    ? (obj.configOptions as Array<{
        id?: string
        currentValue?: string
        options?: Array<{ value?: string; name?: string; description?: string }>
      }>)
    : []

  const concreteModels = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []
  const modelConfig = configOptions.find((c) => c.id === 'model')
  const familyOptions = Array.isArray(modelConfig?.options) ? modelConfig.options : []

  const models: ModelOption[] = []
  let defaultModelId: string | null = modelConfig?.currentValue ?? null

  if (familyOptions.length > 0) {
    for (const fam of familyOptions) {
      const famId = fam.value?.trim()
      if (!famId) continue
      const variantMap: Record<string, string> = {}
      const foundEfforts = new Set<ReasoningEffort>()
      const escapedFam = famId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`^${escapedFam}-(low|medium|high|xhigh|max|ultra)$`)

      for (const cm of concreteModels) {
        const cid = cm.modelId?.trim()
        if (!cid) continue
        const m = cid.match(re)
        if (m) {
          const eff = m[1] as ReasoningEffort
          variantMap[eff] = cid
          foundEfforts.add(eff)
        }
      }

      const efforts = EFFORT_ORDER.filter((e) => foundEfforts.has(e))
      const isDefault = famId === modelConfig?.currentValue
      models.push({
        id: famId,
        displayName: fam.name?.trim() || famId,
        description: fam.description?.trim() || undefined,
        isDefault,
        efforts,
        defaultEffort: efforts.includes('medium')
          ? 'medium'
          : efforts.includes('high')
            ? 'high'
            : (efforts[0] ?? null),
        supportsFastTier: false,
        ...(Object.keys(variantMap).length > 0 ? { variantMap } : {})
      })
    }
  } else {
    // Fallback if configOptions absent: group concrete models directly
    const byFamily = new Map<string, ModelOption>()
    for (const cm of concreteModels) {
      const cid = cm.modelId?.trim()
      if (!cid) continue
      const m = cid.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/)
      if (m) {
        const famId = m[1]!
        const eff = m[2] as ReasoningEffort
        let opt = byFamily.get(famId)
        if (!opt) {
          opt = {
            id: famId,
            displayName: (cm.name || famId).replace(/\s*\([^)]*\)\s*$/, '').trim() || famId,
            description: cm.description,
            isDefault: modelsObj.currentModelId?.startsWith(famId),
            efforts: [],
            variantMap: {}
          }
          byFamily.set(famId, opt)
        }
        if (!opt.efforts.includes(eff)) opt.efforts.push(eff)
        if (opt.variantMap) opt.variantMap[eff] = cid
      } else {
        byFamily.set(cid, {
          id: cid,
          displayName: cm.name?.trim() || cid,
          description: cm.description,
          isDefault: modelsObj.currentModelId === cid,
          efforts: [],
          defaultEffort: null
        })
      }
    }
    for (const opt of byFamily.values()) {
      opt.efforts = EFFORT_ORDER.filter((e) => opt.efforts.includes(e))
      opt.defaultEffort = opt.efforts.includes('medium')
        ? 'medium'
        : (opt.efforts[0] ?? null)
      models.push(opt)
    }
  }

  if (!defaultModelId && models.length > 0) {
    defaultModelId = models.find((m) => m.isDefault)?.id ?? models[0]!.id
  }

  return {
    agentType: 'antigravity',
    models,
    defaultModelId,
    fetchedAt: new Date().toISOString()
  }
}

function resolveMentionAbsPath(rawPath: string, cwd: string): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath)
}

export async function buildAcpPromptBlocks(options: {
  cwd: string
  text: string
  systemContext?: string
  attachments?: LocalAttachment[]
  skills?: PromptSkillRef[]
  mentions?: PromptMentionRef[]
  nativeCommand?: PromptNativeCommandRef
  knownCommandNames: Set<string>
  allowResourceLinks: boolean
}): Promise<Array<Record<string, unknown>>> {
  const {
    cwd,
    text,
    systemContext,
    attachments,
    skills,
    mentions,
    nativeCommand,
    knownCommandNames,
    allowResourceLinks
  } = options

  const extraBlocks: Array<Record<string, unknown>> = []
  const secondaryNotes: string[] = []
  const fileNotes: string[] = []
  const linkedUris = new Set<string>()

  const pushResourceLink = (absPath: string, name: string, mimeType?: string): boolean => {
    if (!allowResourceLinks) return false
    try {
      const uri = pathToFileURL(absPath).href
      if (linkedUris.has(uri)) return true
      linkedUris.add(uri)
      extraBlocks.push({
        type: 'resource_link',
        uri,
        name,
        ...(mimeType ? { mimeType } : {})
      })
      return true
    } catch {
      return false
    }
  }

  // 1. Determine first text block so native /<command> ALWAYS sits at byte 0!
  let primaryText = text
  let invokedCommandName: string | null = null

  if (nativeCommand?.name?.trim()) {
    const cmdName = nativeCommand.name.replace(/^\/+/, '').trim()
    const trimmed = text.trim()
    const prefixRe = new RegExp(`^/${cmdName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`)
    primaryText = prefixRe.test(trimmed)
      ? trimmed
      : trimmed
        ? `/${cmdName} ${trimmed}`
        : `/${cmdName}`
    invokedCommandName = cmdName
  } else {
    const rawSlashMatch = text.trimStart().match(/^\/([A-Za-z0-9._:-]+)(?:\s+([\s\S]*))?$/)
    if (rawSlashMatch && knownCommandNames.has(rawSlashMatch[1]!)) {
      primaryText = text.trimStart()
      invokedCommandName = rawSlashMatch[1]!
    } else if (skills && skills.length > 0) {
      const firstSlug = skills[0]!.slug.replace(/^\/+/, '').trim()
      if (firstSlug && knownCommandNames.has(firstSlug)) {
        const trimmed = text.trim()
        primaryText = trimmed ? `/${firstSlug} ${trimmed}` : `/${firstSlug}`
        invokedCommandName = firstSlug
      }
    }
  }

  // 2. Skills -> native resource_link (plus concise fallback note for unlinked skills)
  const fallbackSkills: string[] = []
  const additionalLinkedSkills: string[] = []
  for (const sk of skills ?? []) {
    const slug = sk.slug.replace(/^\/+/, '').trim()
    const hasPath = Boolean(sk.path?.trim())
    const linked = hasPath
      ? pushResourceLink(resolveMentionAbsPath(sk.path, cwd), slug || sk.name)
      : false
    if (slug && slug !== invokedCommandName) {
      if (linked) {
        additionalLinkedSkills.push(`/${slug}`)
      } else {
        fallbackSkills.push(`- /${slug} (${sk.name})${hasPath ? `: ${sk.path}` : ''}`)
      }
    }
  }
  if (additionalLinkedSkills.length > 0) {
    secondaryNotes.push(
      `${tMain('adapter.prompt.additionalSkills')}\n${additionalLinkedSkills.join(', ')}`
    )
  }
  if (fallbackSkills.length > 0) {
    secondaryNotes.push(`${tMain('adapter.prompt.specifiedSkills')}\n${fallbackSkills.join('\n')}`)
  }

  // 3. Mentions -> native ACP resource_link for file/folder/skill; text context for thread/memory
  const textMentionLines: string[] = []
  for (const m of mentions ?? []) {
    if ((m.kind === 'file' || m.kind === 'folder') && m.path?.trim()) {
      const absPath = resolveMentionAbsPath(m.path.trim(), cwd)
      const linked = pushResourceLink(absPath, m.label || path.basename(absPath))
      if (!linked) {
        textMentionLines.push(
          `- [${m.kind === 'folder' ? tMain('adapter.prompt.folderTag') : tMain('adapter.prompt.fileTag')}] ${m.label}: ${absPath}`
        )
      }
    } else if (m.kind === 'skill' && m.path?.trim()) {
      const absPath = resolveMentionAbsPath(m.path.trim(), cwd)
      const linked = pushResourceLink(absPath, m.label)
      if (!linked) {
        textMentionLines.push(`- [Skill] ${m.label} (${absPath})`)
      }
    } else if (m.kind === 'thread') {
      textMentionLines.push(
        `- [${tMain('adapter.prompt.threadTag')}] ${m.label}${m.content ? `\n${m.content}` : ''}`
      )
    } else if (m.kind === 'memory') {
      textMentionLines.push(
        `- [${tMain('adapter.prompt.memoryTag')}] ${m.label}${m.content ? `\n${m.content}` : ''}`
      )
    } else if (m.kind === 'plugin' || m.kind === 'app' || m.kind === 'mcp') {
      textMentionLines.push(
        `- [${m.kind.toUpperCase()}] ${m.label}${m.uri || m.path ? ` (${m.uri || m.path})` : ''}`
      )
    } else {
      textMentionLines.push(`- [${m.kind}] ${m.label}${m.path ? `: ${m.path}` : ''}`)
    }
  }
  if (textMentionLines.length > 0) {
    secondaryNotes.push(
      `${tMain('adapter.prompt.referencedContext')}\n${textMentionLines.join('\n')}`
    )
  }

  // 4. Attachments -> native image blocks & resource_links (fallback to text note if needed)
  for (const att of attachments ?? []) {
    const rawPath = att.path?.trim()
    if (!rawPath) continue
    const absPath = resolveMentionAbsPath(rawPath, cwd)
    if (isVisionImageAttachment(att)) {
      const mimeType = resolveVisionImageMime(att)
      try {
        const buf = await readFile(absPath)
        if (buf.length <= 4 * 1024 * 1024) {
          extraBlocks.push({
            type: 'image',
            data: buf.toString('base64'),
            mimeType
          })
          continue
        }
      } catch {
        // Fallback to resource link or path note
      }
      if (!pushResourceLink(absPath, att.name, mimeType)) {
        fileNotes.push(`- [${tMain('adapter.prompt.imageTag')}] ${att.name}: ${absPath}`)
      }
    } else {
      if (!pushResourceLink(absPath, att.name, att.mimeType)) {
        fileNotes.push(`- ${att.name}: ${absPath}`)
      }
    }
  }
  if (fileNotes.length > 0) {
    secondaryNotes.push(`${tMain('adapter.prompt.attachedFiles')}\n${fileNotes.join('\n')}`)
  }

  // Assemble blocks:
  // - When a native /<command> is active, byte 0 MUST be primaryText (`/<command>`).
  // - For normal turns (including messages starting with Unix paths like `/Users/...` or API
  //   routes like `/api/v1/...`), emit static `systemContext` as Block 0 before `primaryText`
  //   so the static prefix sits at byte 0 for optimal Prompt Cache prefix sharing.
  const isSlashCommand = Boolean(invokedCommandName)
  const blocks: Array<Record<string, unknown>> = []
  if (!isSlashCommand && systemContext?.trim()) {
    blocks.push({ type: 'text', text: systemContext.trim() })
    blocks.push({ type: 'text', text: primaryText })
    if (secondaryNotes.length > 0) {
      blocks.push({ type: 'text', text: secondaryNotes.join('\n\n') })
    }
  } else {
    blocks.push({ type: 'text', text: primaryText })
    const secondaryParts: string[] = []
    if (systemContext?.trim()) secondaryParts.push(systemContext.trim())
    if (secondaryNotes.length > 0) secondaryParts.push(secondaryNotes.join('\n\n'))
    if (secondaryParts.length > 0) {
      blocks.push({ type: 'text', text: secondaryParts.join('\n\n') })
    }
  }

  blocks.push(...extraBlocks)
  return blocks
}

export class AcpAgentAdapter implements AgentAdapter {
  public readonly kind: AcpKind
  private readonly runtimes = new Map<string, AcpSessionRuntime>()
  private readonly cleanedOverlayRoots = new Set<string>()
  private readonly idleTtlMs: number
  private readonly idleSweepIntervalMs: number
  private readonly maxRuntimes: number
  private readonly catalogCacheTtlMs: number
  private idleSweepTimer: NodeJS.Timeout | null = null
  private cachedCatalog: AgentModelCatalog | null = null
  private cachedCatalogEnvFingerprint: string | null = null
  private cachedCatalogFetchedAtMs = 0
  private cachedCapabilities: AgentCapabilitiesSnapshot | null = null
  private cachedCapabilitiesScope: string | null = null
  private cachedCapabilitiesFetchedAtMs = 0
  private readonly inFlightProbes = new Map<
    string,
    Promise<{ catalog: AgentModelCatalog | null; commands: AgentNativeCommand[] }>
  >()

  private readonly resolveAgyAccountKey?: () => string
  private readonly onQuotaUpdate?: AgyAdapterOptions['onQuotaUpdate']

  constructor(
    private readonly getSettings?: () => AppSettings,
    private readonly resolveDetectedBinary?: () => string | null,
    private readonly resolveActiveRuntimeIsolation?: () => AgentRuntimeIsolation | null,
    options?: AgyAdapterOptions
  ) {
    this.kind = options?.kind ?? 'antigravity'
    this.onQuotaUpdate = options?.onQuotaUpdate
    this.idleTtlMs = Math.max(1_000, options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS)
    this.idleSweepIntervalMs = Math.max(
      250,
      options?.idleSweepIntervalMs ?? Math.min(this.idleTtlMs, DEFAULT_IDLE_SWEEP_INTERVAL_MS)
    )
    this.maxRuntimes = Math.max(1, options?.maxRuntimes ?? DEFAULT_MAX_RUNTIMES)
    this.catalogCacheTtlMs = Math.max(0, options?.catalogCacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS)
    this.resolveAgyAccountKey = options?.resolveAgyAccountKey
  }

  private hasActiveSubagents(rt: AcpSessionRuntime): boolean {
    for (const child of rt.subagents.values()) {
      if (!TERMINAL_ACP_SUBAGENT_STATUSES.has(child.status.toLowerCase())) {
        return true
      }
    }
    return false
  }

  private isRuntimeIdle(rt: AcpSessionRuntime): boolean {
    return (
      !rt.initializing &&
      rt.activeTurn === null &&
      rt.pendingApprovals.size === 0 &&
      rt.pendingQuestions.size === 0 &&
      !this.hasActiveSubagents(rt)
    )
  }

  private ensureIdleSweepTimer(): void {
    if (this.idleSweepTimer || this.runtimes.size === 0) return
    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleRuntimes().catch(() => undefined)
    }, this.idleSweepIntervalMs)
    this.idleSweepTimer.unref?.()
  }

  private stopIdleSweepTimer(): void {
    if (!this.idleSweepTimer) return
    clearInterval(this.idleSweepTimer)
    this.idleSweepTimer = null
  }

  public async sweepIdleRuntimes(nowMs = Date.now()): Promise<string[]> {
    const evicted: string[] = []
    for (const [sessionId, rt] of Array.from(this.runtimes.entries())) {
      if (!this.isRuntimeIdle(rt)) continue
      if (!rt.client.isAlive || nowMs - rt.lastUsedAt >= this.idleTtlMs) {
        evicted.push(sessionId)
      }
    }
    if (evicted.length > 0) {
      await Promise.allSettled(evicted.map((id) => this.closeSession(id)))
    }
    if (this.runtimes.size === 0) {
      this.stopIdleSweepTimer()
    }
    return evicted
  }

  private async evictOverflowIdleRuntimes(excludeSessionId: string): Promise<void> {
    const excess = this.runtimes.size - (this.maxRuntimes - 1)
    if (excess <= 0) return
    const candidates = Array.from(this.runtimes.values())
      .filter((rt) => rt.sessionId !== excludeSessionId && this.isRuntimeIdle(rt))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      .slice(0, excess)
    if (candidates.length > 0) {
      await Promise.allSettled(candidates.map((rt) => this.closeSession(rt.sessionId)))
    }
  }

  private resolveAccountKey(): string {
    if (isCustomAgentKind(this.kind)) {
      return createHash('sha256').update(JSON.stringify(this.getSettings?.().customAcpAgents?.[this.kind] ?? null)).digest('hex')
    }
    return this.resolveAgyAccountKey?.() ?? 'native'
  }

  private currentEnvFingerprint(isolation?: AgentRuntimeIsolation): string {
    const agyIso = this.resolveAgyIsolation(isolation)
    return envFingerprintOf(
      this.resolveBinary(),
      this.resolveExtraEnv(),
      agyIso?.agyGeminiDir,
      this.resolveAccountKey()
    )
  }

  private findMatchingAliveRuntime(cwd: string, envFp: string, requireCommands = false): AcpSessionRuntime | null {
    const resolvedCwd = path.resolve(cwd)
    let best: AcpSessionRuntime | null = null
    for (const rt of this.runtimes.values()) {
      if (!rt.client.isAlive || rt.envFingerprint !== envFp) continue
      if (path.resolve(rt.cwd) !== resolvedCwd) continue
      if (requireCommands && !rt.availableCommands.length) continue
      if (!best || rt.lastUsedAt > best.lastUsedAt) {
        best = rt
      }
    }
    return best
  }

  private resolveBinary(): string {
    if (isCustomAgentKind(this.kind)) {
      const command = this.getSettings?.().customAcpAgents?.[this.kind]?.command
      if (!command) throw new Error(`Missing ACP configuration: ${this.kind}`)
      if (command.startsWith('~/')) return path.join(os.homedir(), command.slice(2))
      return path.isAbsolute(command) ? command : this.resolveDetectedBinary?.() || command
    }
    const rawOverride = this.getSettings?.().agentBinaryOverrides?.[this.kind]?.trim()
    if (rawOverride) {
      return rawOverride.startsWith('~/') ? path.join(os.homedir(), rawOverride.slice(2)) : rawOverride
    }
    return this.resolveDetectedBinary?.() || AGENT_BINARIES[this.kind]
  }

  private resolveExtraEnv(): Record<string, string> {
    const env = this.getSettings?.().agentExtraEnv ?? {}
    return this.kind === 'antigravity' ? { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : env
  }

  private resolveAgyIsolation(
    isolation?: AgentRuntimeIsolation | null,
    options?: { allowPersonal?: boolean }
  ): {
    baseGeminiDir: string
    sharedAgyGeminiDir: string
    agyGeminiDir: string
    agyAppDataDirName: string
  } | null {
    if (this.kind !== 'antigravity') return null
    const chosen = isolation ?? this.resolveActiveRuntimeIsolation?.() ?? null
    const rawDir = chosen?.agyGeminiDir?.trim()
    if (!rawDir) return null
    const baseGeminiDir = path.resolve(rawDir)
    const sharedAgyGeminiDir = path.resolve(
      chosen?.sharedAgyGeminiDir?.trim() || path.join(path.dirname(baseGeminiDir), 'shared-gemini')
    )
    const selectedDir = options?.allowPersonal === false ? sharedAgyGeminiDir : baseGeminiDir
    return {
      baseGeminiDir,
      sharedAgyGeminiDir,
      agyGeminiDir: selectedDir,
      agyAppDataDirName: chosen?.agyAppDataDirName?.trim() || DEFAULT_AGY_APP_DATA_DIR
    }
  }

  /**
   * Returns true when every live AGY runtime using `agyGeminiDir` (via `rt.skillsBaseDir`, covering
   * both direct `gemini` and shared-only `shared-gemini` overlays — or all runtimes when omitted)
   * has no active turn / pending prompt AND has been idle for at least `idleMs` (default 5 min).
   * Used to gate routine AGY skill disk writes so active conversations keep warm KV cache.
   */
  public isIdleForSkillFlush(
    agyGeminiDir?: string | null,
    idleMs = 300_000,
    nowMs = Date.now()
  ): boolean {
    const normalized = agyGeminiDir ? path.resolve(agyGeminiDir) : null
    for (const rt of this.runtimes.values()) {
      if (!rt.client.isAlive) continue
      if (normalized) {
        const effectiveSkillsBase = rt.skillsBaseDir
          ? path.resolve(rt.skillsBaseDir)
          : rt.skillsBaseDir === null
            ? null
            : rt.agyGeminiDir
              ? path.resolve(rt.agyGeminiDir)
              : null
        if (!effectiveSkillsBase || effectiveSkillsBase !== normalized) continue
      }
      if (!this.isRuntimeIdle(rt)) return false
      const idleSince = rt.lastTurnCompletedAt || rt.lastUsedAt
      if (nowMs - idleSince < idleMs) return false
    }
    return true
  }

  public onSkillsChanged(isolation: AgentRuntimeIsolation): void {
    const envFp = this.currentEnvFingerprint(isolation)
    // Cache-safe: NEVER mark live runtimes for respawn or kill active AGY processes mid-session!
    // Only refresh cached capabilities & clear in-flight probes so new sessions see updated skills.
    if (this.cachedCapabilitiesScope?.endsWith(`\0${envFp}`)) {
      this.cachedCapabilities = null
      this.cachedCapabilitiesScope = null
    }
    for (const scope of this.inFlightProbes.keys()) {
      if (scope.endsWith(`\0${envFp}`)) this.inFlightProbes.delete(scope)
    }
  }

  private cacheCommands(scope: string, commands: AgentNativeCommand[]): AgentCapabilitiesSnapshot {
    this.cachedCapabilities = {
      agentType: this.kind,
      commands,
      skills: agyCommandsToSkills(commands),
      plugins: [],
      apps: [],
      mcpServers: [],
      fetchedAt: new Date().toISOString()
    }
    this.cachedCapabilitiesScope = scope
    this.cachedCapabilitiesFetchedAtMs = Date.now()
    return this.cachedCapabilities
  }

  private knownCommandNames(rt: AcpSessionRuntime): Set<string> {
    const names = new Set<string>(this.kind === 'antigravity' ? AGY_CORE_WORKFLOW_NAMES : [])
    const cached = this.cachedCapabilitiesScope === commandScope(rt.cwd, rt.envFingerprint)
      ? this.cachedCapabilities?.commands
      : undefined
    for (const c of rt.availableCommands.length ? rt.availableCommands : cached ?? []) names.add(c.name)
    return names
  }

  private parseCatalog(session: AcpSessionOptions): AgentModelCatalog {
    return this.kind === 'antigravity'
      ? parseAgyModelsFromSessionNew(session)
      : acpModelCatalog(this.kind, session)
  }

  private async probeAcpSession(cwd: string): Promise<{
    catalog: AgentModelCatalog | null
    commands: AgentNativeCommand[]
  }> {
    const envFp = this.currentEnvFingerprint()
    const scope = commandScope(cwd, envFp)
    const existing = this.inFlightProbes.get(scope)
    if (existing) return existing

    const promise = this.runAcpProbe(cwd, envFp).then(result => {
      // A sync may have invalidated this probe while ACP was discovering commands.
      if (this.inFlightProbes.get(scope) !== promise) return { ...result, commands: [] }
      if (result.commands.length) this.cacheCommands(scope, result.commands)
      return result
    }).finally(() => {
      if (this.inFlightProbes.get(scope) === promise) {
        this.inFlightProbes.delete(scope)
      }
    })
    this.inFlightProbes.set(scope, promise)
    return promise
  }

  private initializeParams() {
    return {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        cursors: {},
        subagents: {},
        // Request the same model IDs as cursor/list_available_models, with effort separate.
        ...(this.kind === 'cursor' ? { _meta: { parameterizedModelPicker: true } } : {})
      },
      clientInfo: { name: 'tboat', version: '0.1.0' }
    }
  }

  public async readAccountQuota(): Promise<unknown> {
    const fingerprint = this.currentEnvFingerprint()
    const live = [...this.runtimes.values()].find(rt =>
      rt.client.isAlive && rt.acpSessionId && rt.envFingerprint === fingerprint
    )
    const cwd = os.tmpdir()
    const client = live?.client ?? new JsonRpcStdioClient({
      command: this.resolveBinary(), args: acpArguments(this.kind, this.getSettings?.()),
      env: buildAugmentedEnv(this.resolveExtraEnv()), cwd, onNotification: () => {}
    })
    try {
      const supportsQuota = live ? live.supportsQuota : Boolean((await client.request<{
        agentCapabilities?: { quota?: object }
      }>('initialize', this.initializeParams(), 15_000)).agentCapabilities?.quota)
      if (!supportsQuota && this.kind !== 'kiro') return null
      if (!supportsQuota) {
        // Kiro v3 is account-scoped. Its v2 command requires the ACP session ID.
        try {
          return await client.request('_kiro/account/getUsage', {}, 10_000)
        } catch (err) {
          if (!(err instanceof JsonRpcError) || err.code !== -32601) throw err
        }
      }
      // claude-agent-acp performs its usage read through a live query. Never send a prompt.
      let sessionId = live?.acpSessionId
      if (!sessionId && (this.kind === 'claude' || !supportsQuota)) {
        const session = await client.request<{ sessionId: string }>('session/new', { cwd, mcpServers: [] }, 20_000)
        sessionId = session.sessionId
      }
      if (supportsQuota) return await client.request('quota/status', {}, 10_000)
      return await client.request('_kiro.dev/commands/execute', { sessionId, command: { command: 'usage', args: {} } }, 10_000)
    } finally {
      if (!live) await client.dispose()
    }
  }

  private async runAcpProbe(
    cwd: string,
    envFp: string
  ): Promise<{
    catalog: AgentModelCatalog | null
    commands: AgentNativeCommand[]
  }> {
    let probe: JsonRpcStdioClient | null = null
    let capturedCommands: AgentNativeCommand[] = []
    let agentVersion: string | undefined
    let resolveCommands!: () => void
    const commandsReceived = new Promise<void>((resolve) => {
      resolveCommands = resolve
    })

    try {
      const agyIso = this.resolveAgyIsolation()
      const settings = this.getSettings?.()
      const command = this.resolveBinary()
      const env = buildAugmentedEnv(this.resolveExtraEnv())
      const acpArgs = acpArguments(this.kind, settings)
      if (agyIso) {
        await prepareIsolatedAgyGeminiDir(agyIso.baseGeminiDir, agyIso.agyAppDataDirName)
        await stripManagedAgyMcpConfig(agyIso.baseGeminiDir).catch(() => undefined)
        acpArgs.push(
          '--gemini-dir',
          agyIso.baseGeminiDir,
          '--app-data-dir',
          agyIso.agyAppDataDirName
        )
      }
      probe = new JsonRpcStdioClient({
        command,
        args: acpArgs,
        cwd,
        env,
        onNotification: (notif) => {
          if (notif.method !== 'session/update') return
          const params = (notif.params ?? {}) as Record<string, unknown>
          const update = (params.update ?? {}) as Record<string, unknown>
          if (update.sessionUpdate === 'available_commands_update') {
            const parsed = parseAcpCommands(update.availableCommands, this.kind)
            if (parsed.length > 0) {
              capturedCommands = parsed
              resolveCommands()
            }
          }
        }
      })
      const initialized = await probe.request<{
        agentInfo?: { version?: string }
        agentCapabilities?: { auth?: { status?: object } }
        authMethods?: { id: string }[]
      }>(
        'initialize',
        this.initializeParams(),
        15_000
      )
      agentVersion = initialized?.agentInfo?.version
      const auth = this.kind !== 'antigravity' && initialized?.agentCapabilities?.auth?.status
        ? await probe.request<{ state: string }>('auth/status', {}, 5_000).catch(() => ({ state: 'unknown' }))
        : null
      // Hermes only advertises its runtime provider when it found credentials.
      if (this.kind === 'hermes' && !initialized.authMethods?.length && !auth) {
        this.cachedCatalog = null
        return {
          catalog: { ...acpModelCatalog('hermes', {}), authStatus: 'unauthenticated', agentVersion },
          commands: []
        }
      }
      let catalog: AgentModelCatalog
      if (this.kind === 'cursor') {
        catalog = await cursorModelCatalog(probe)
      } else {
        const session = await probe.request<AcpSessionOptions & { sessionId: string }>(
          'session/new', { cwd, mcpServers: [] }, 20_000
        )
        if (!session?.sessionId) return { catalog: null, commands: [] }
        catalog = this.parseCatalog(session)
        if (this.kind !== 'antigravity') {
          await checkAcpAccess(catalog, command, cwd, env, auth,
            isCustomAgentKind(this.kind) ? settings?.customAcpAgents?.[this.kind] : undefined)
        }
      }
      if (agentVersion) catalog.agentVersion = agentVersion
      if (auth?.state === 'unauthenticated') catalog.authStatus = auth.state
      // A custom agent may return a public catalog even without credentials.
      if (catalog.authStatus === 'unauthenticated' ||
          (isCustomAgentKind(this.kind) && catalog.authStatus !== 'authenticated')) {
        this.cachedCatalog = null
        return { catalog: { ...catalog, models: [], defaultModelId: null }, commands: [] }
      }
      if (catalog.models.length > 0) {
        this.cachedCatalog = catalog
        this.cachedCatalogEnvFingerprint = envFp
        this.cachedCatalogFetchedAtMs = Date.now()
      }

      // Wait up to 1500ms for available_commands_update notification after session/new
      if (this.kind !== 'cursor' && capturedCommands.length === 0) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          commandsReceived,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1500)
          })
        ])
        if (timer) clearTimeout(timer)
      }

      return { catalog, commands: capturedCommands }
    } catch (error) {
      if (this.kind !== 'antigravity' && error instanceof JsonRpcError && error.code === -32000) {
        const catalog = acpModelCatalog(this.kind, {})
        catalog.authStatus = 'unauthenticated'
        catalog.agentVersion = agentVersion
        this.cachedCatalog = null
        return { catalog, commands: [] }
      }
      if (this.kind === 'opencode' || isCustomAgentKind(this.kind)) this.cachedCatalog = null
      return { catalog: null, commands: capturedCommands }
    } finally {
      await probe?.dispose()
    }
  }

  public async getModelCatalog(cwd: string, refresh = false): Promise<AgentModelCatalog> {
    const envFp = this.currentEnvFingerprint()
    if (
      !refresh && this.cachedCatalog &&
      this.cachedCatalog.models.length > 0 &&
      this.cachedCatalogEnvFingerprint === envFp
    ) {
      if (Date.now() - this.cachedCatalogFetchedAtMs < this.catalogCacheTtlMs) {
        return this.cachedCatalog
      }
      const matchingRuntime = this.findMatchingAliveRuntime(cwd, envFp)
      if (matchingRuntime) {
        matchingRuntime.lastUsedAt = Date.now()
        return this.cachedCatalog
      }
    }

    const { catalog } = await this.probeAcpSession(cwd)
    if (catalog && (this.kind !== 'antigravity' || catalog.models.length > 0)) return catalog
    return (
      (this.cachedCatalogEnvFingerprint === envFp ? this.cachedCatalog : null) ?? {
        agentType: this.kind,
        models: [],
        defaultModelId: null,
        fetchedAt: new Date().toISOString()
      }
    )
  }

  public async getCapabilities(cwd: string): Promise<AgentCapabilitiesSnapshot> {
    const envFp = this.currentEnvFingerprint()
    const scope = commandScope(cwd, envFp)
    const reusableRuntime = this.findMatchingAliveRuntime(cwd, envFp, true)
    if (reusableRuntime) {
      reusableRuntime.lastUsedAt = Date.now()
      return this.cacheCommands(scope, reusableRuntime.availableCommands)
    }

    if (
      this.cachedCapabilities &&
      this.cachedCapabilities.commands.length > 0 &&
      this.cachedCapabilitiesScope === scope &&
      Date.now() - this.cachedCapabilitiesFetchedAtMs < this.catalogCacheTtlMs
    ) {
      return this.cachedCapabilities
    }

    // Cursor announces its commands only when an actual session is opened.
    const commands = this.kind === 'cursor' ? [] : (await this.probeAcpSession(cwd)).commands
    if (commands.length > 0) {
      return this.cacheCommands(scope, commands)
    }
    return (
      (this.cachedCapabilitiesScope === scope ? this.cachedCapabilities : null) ?? {
        agentType: this.kind,
        commands: [],
        skills: [],
        plugins: [],
        apps: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    )
  }

  public async compactThread(sessionId: string): Promise<boolean | 'interrupted'> {
    const rt = this.runtimes.get(sessionId)
    if (!rt || !rt.client.isAlive || !rt.acpSessionId || rt.activeTurn) return false
    if (this.kind !== 'antigravity' && !rt.availableCommands.some(cmd => cmd.name === 'compact')) return false
    const acpSessionId = rt.acpSessionId
    const compactTurn: ActiveAcpTurn = {
      messageId: `compact-${randomUUID()}`,
      acpSessionId,
      turnId: randomUUID(),
      startedAtMs: Date.now(),
      declineAllApprovals: true,
      callbacks: {
        onEvent: () => undefined,
        onExternalThreadId: () => undefined
      },
      activeThinkingId: null,
      activeTextId: null,
      startedTools: new Map()
    }
    rt.activeTurn = compactTurn
    rt.lastUsedAt = Date.now()
    try {
      const res = (await rt.client.request(
        'session/prompt',
        {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text: '/compact' }]
        },
        60_000
      )) as { stopReason?: string } | null
      const now = Date.now()
      rt.lastUsedAt = now
      rt.lastTurnCompletedAt = now
      if (res?.stopReason === 'cancelled') return 'interrupted'
      rt.needsPostCompactContextRefresh = true
      return true
    } catch {
      return false
    } finally {
      if (rt.activeTurn === compactTurn) {
        rt.activeTurn = null
      }
      const now = Date.now()
      rt.lastUsedAt = now
      rt.lastTurnCompletedAt = now
    }
  }

  public async applyLiveConfig(sessionId: string, patch: AgentLiveConfigPatch): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()
    if (patch.permissionMode) {
      rt.permissionMode = patch.permissionMode
    }
    if (rt.client.isAlive && rt.acpSessionId) {
      await this.syncAcpModeAndModel(
        rt,
        rt.permissionMode,
        patch.modelId ?? null,
        patch.reasoningEffort ?? null
      )
    }
  }

  public async forkThread(
    sessionId: string,
    cwd: string,
    mcpEnv: TboatMcpEnv | null,
    browserMcp?: BrowserMcpConfig | null,
    workbenchMcp?: WorkbenchMcpConfig | null,
    point?: { threadId: string; messageId?: string },
    knowledgeMcp?: LocalKnowledgeMcpConfig | null,
    subagentMcp?: SubagentMcpConfig | null,
    computerMcp?: ComputerMcpConfig | null
  ): Promise<string | null> {
    const rt = this.runtimes.get(sessionId)
    if (!rt || !rt.client.isAlive || !rt.acpSessionId || !rt.supportsFork || (point && rt.acpSessionId !== point.threadId)) return null
    rt.lastUsedAt = Date.now()
    const mcpServers = buildAcpMcpServers(
      mcpEnv,
      browserMcp,
      workbenchMcp,
      knowledgeMcp,
      {
        includeKnowledgeInAcp: !rt.usesEagerConfigFile,
        includeSubagentInAcp: !rt.usesEagerSubagentConfigFile
      },
      subagentMcp,
      computerMcp
    )
    try {
      const res = (await rt.client.request(
        'session/fork',
        { sessionId: rt.acpSessionId, cwd, mcpServers, ...(point?.messageId ? { cursorId: point.messageId } : {}) },
        15_000
      )) as { sessionId?: string } | null
      if (res?.sessionId) {
        rt.abandonedForkIds.add(res.sessionId)
      }
      return res?.sessionId ?? null
    } catch {
      return null
    }
  }

  /**
   * Zero-spawn warm-process forked turn: forks directly on the parent session's already-warm
   * ACP client using the parent's same MCP servers (preserving prefix cache), runs a single
   * `session/prompt` with `declineAllApprovals: true` (silently cancelling any permission/question
   * requests), and never mutates `rt.acpSessionId`.
   */
  public async runForkedTurn(params: AgentForkedTurnParams): Promise<AgentForkedTurnResult> {
    params.signal?.throwIfAborted()
    const rt = this.runtimes.get(params.parentSessionId)
    if (
      !rt ||
      !rt.client.isAlive ||
      !rt.acpSessionId ||
      !rt.supportsFork ||
      rt.activeTurn !== null ||
      rt.pendingApprovals.size > 0 ||
      rt.pendingQuestions.size > 0 ||
      this.hasActiveSubagents(rt)
    ) {
      return {
        ok: false,
        text: '',
        error: `No available ${agentName(this.kind)} session to fork`
      }
    }

    rt.lastUsedAt = Date.now()
    const mcpServers = buildAcpMcpServers(
      params.mcpEnv,
      params.browserMcp,
      params.workbenchMcp,
      params.knowledgeMcp,
      {
        includeKnowledgeInAcp: !rt.usesEagerConfigFile,
        includeSubagentInAcp: !rt.usesEagerSubagentConfigFile
      },
      params.subagentMcp,
      params.computerMcp
    )
    let forkedSessionId: string | null = null
    try {
      const res = (await rt.client.request(
        'session/fork',
        { sessionId: rt.acpSessionId, cwd: params.cwd, mcpServers },
        15_000
      )) as { sessionId?: string } | null
      forkedSessionId = res?.sessionId ?? null
      if (forkedSessionId) {
        rt.abandonedForkIds.add(forkedSessionId)
      }
    } catch (err) {
      return {
        ok: false,
        text: '',
        error: `session/fork failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    params.signal?.throwIfAborted()
    if (!forkedSessionId) {
      return { ok: false, text: '', error: 'session/fork returned empty sessionId' }
    }

    if (
      !rt.client.isAlive ||
      rt.activeTurn !== null ||
      rt.pendingApprovals.size > 0 ||
      rt.pendingQuestions.size > 0 ||
      this.hasActiveSubagents(rt)
    ) {
      return {
        ok: false,
        text: '',
        forkedThreadId: forkedSessionId,
        error: 'Parent Antigravity runtime became busy during fork'
      }
    }

    const timeoutMs = Math.max(50, Math.min(30_000, params.timeoutMs ?? 15_000))
    let buf = ''
    let lastNonEmptyBuf = ''
    let sawToolSinceLastText = false
    let lastTextBlockId: string | null = null
    const ephemeralTurn: ActiveAcpTurn = {
      messageId: `fork-${randomUUID()}`,
      acpSessionId: forkedSessionId,
      turnId: randomUUID(),
      startedAtMs: Date.now(),
      declineAllApprovals: true,
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (event) => {
          if (event.type === 'tool_call_started' || event.type === 'tool_call_completed') {
            if (buf.trim()) lastNonEmptyBuf = buf
            sawToolSinceLastText = true
          } else if (event.type === 'text_delta') {
            params.onText?.()
            if (
              sawToolSinceLastText ||
              (event.blockId && lastTextBlockId && event.blockId !== lastTextBlockId)
            ) {
              if (buf.trim()) lastNonEmptyBuf = buf
              buf = ''
              sawToolSinceLastText = false
            }
            if (event.blockId) lastTextBlockId = event.blockId
            buf += event.delta
          }
        }
      },
      activeThinkingId: null,
      activeTextId: null,
      startedTools: new Map()
    }

    rt.activeTurn = ephemeralTurn
    let timer: NodeJS.Timeout | null = null
    let promptResult: { usage?: unknown } | null = null
    let onAbort: (() => void) | undefined

    try {
      // ACP forks inherit the parent's effort. Apply the requested variant only to the child.
      const modelId = params.modelId ?? this.cachedCatalog?.defaultModelId
      const model = this.cachedCatalog?.models.find(option => option.id === modelId)
      const variant = params.reasoningEffort && model?.variantMap?.[params.reasoningEffort]
      if (variant) {
        await rt.client.request('session/set_model', {
          sessionId: forkedSessionId,
          modelId: variant
        }, Math.min(timeoutMs, 10_000))
        params.signal?.throwIfAborted()
      }
      const promptReq = rt.client.request(
        'session/prompt',
        {
          sessionId: forkedSessionId,
          prompt: [{ type: 'text', text: params.prompt }]
        },
        timeoutMs
      )
      // Suppress unhandled rejection if timeout settles first and promptReq rejects after session/cancel
      promptReq.catch(() => undefined)
      promptResult = await Promise.race([
        promptReq,
        new Promise<never>((_resolve, reject) => {
          const cancel = (error: Error) => {
            if (rt.client.isAlive) {
              rt.client.notify('session/cancel', { sessionId: forkedSessionId })
            }
            reject(error)
          }
          onAbort = () => cancel(params.signal!.reason)
          params.signal?.addEventListener('abort', onAbort, { once: true })
          timer = setTimeout(() => cancel(new Error(`Forked ${agentName(this.kind)} turn timed out after ${timeoutMs}ms`)), timeoutMs)
          timer.unref?.()
        })
      ]) as { usage?: unknown } | null

      return {
        ok: true,
        text: (buf.trim() || lastNonEmptyBuf.trim()),
        forkedThreadId: forkedSessionId
      }
    } catch (err) {
      return {
        ok: false,
        text: '',
        forkedThreadId: forkedSessionId,
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (onAbort) params.signal?.removeEventListener('abort', onAbort)
      params.onUsage?.(this.kind, params.modelId ?? null, readTokenUsage(promptResult?.usage))
      if (timer) clearTimeout(timer)
      if (rt.activeTurn === ephemeralTurn) {
        rt.activeTurn = null
      }
      rt.lastUsedAt = Date.now()
    }
  }

  public async sendTurn(params: AgentSendTurnParams): Promise<void> {
    const rt = await this.ensureRuntime(params)

    if (rt.activeTurn) {
      throw new Error(tMain('adapter.error.turnInProgress'))
    }

    rt.lastUsedAt = Date.now()
    if (!params.preserveWarmSessionMode) {
      rt.permissionMode = params.permissionMode
    }
    try {
      const { sessionId, createdFresh } = await this.ensureAcpSession(rt, params)
      await this.promptSession(rt, params, sessionId, createdFresh)
    } catch (error) {
      if (this.kind !== 'antigravity' && error instanceof JsonRpcError) {
        if (error.code === -32000) {
          await this.closeSession(params.sessionId)
          const name = agentName(this.kind)
          throw new Error(getMainLocale().startsWith('zh')
            ? `请先在「设置 → AI 提供商」中登录 ${name}。`
            : `Sign in to ${name} in Settings → AI Providers first.`)
        }
        const details = (error.data as { details?: unknown } | null)?.details
        if (typeof details === 'string') throw new Error(details)
      }
      throw error
    }
  }

  private async promptSession(
    rt: AcpSessionRuntime,
    params: AgentSendTurnParams,
    acpSessionId: string,
    createdFresh: boolean
  ): Promise<void> {
    if (!params.preserveWarmSessionMode || createdFresh) {
      await this.syncAcpModeAndModel(
        rt,
        params.permissionMode,
        params.modelId,
        params.reasoningEffort
      )
    }
    if (params.requirePlanMode && rt.appliedModeId !== 'plan') {
      throw new Error(getMainLocale().startsWith('zh')
        ? `${agentName(this.kind)} 未确认计划模式，已取消复核。`
        : `${agentName(this.kind)} did not confirm plan mode. Review cancelled.`)
    }

    if (params.signal?.aborted) {
      params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
      return
    }
    const turnId = randomUUID()
    const startedAtMs = Date.now()
    rt.activeTurn = {
      messageId: params.messageId,
      acpSessionId,
      turnId,
      startedAtMs,
      declineAllApprovals: Boolean(params.declineAllApprovals),
      knowledgeExtractionOnly: Boolean(params.knowledgeExtractionOnly),
      callbacks: params.callbacks,
      activeThinkingId: null,
      activeTextId: null,
      startedTools: new Map()
    }

    params.callbacks.onEvent({
      type: 'turn_started',
      sessionId: params.sessionId,
      turnId,
      messageId: params.messageId
    })

    // An interactive request lives until the server replies, exits or receives session/cancel.
    // Utility work retains a bounded deadline and never waits for interactive input.
    const promptTimeout = params.declineAllApprovals ? 600_000 : 0
    let promptRes: { usage?: Record<string, unknown>; stopReason?: string } | null = null
    try {
      const knownCmds = this.knownCommandNames(rt)
      const shouldInjectInitialContext =
        createdFresh || Boolean(rt.needsPostCompactContextRefresh) || Boolean(params.reinjectSystemContext)
      const initialContext = shouldInjectInitialContext
        ? (params.systemContext ?? params.fallbackSystemContext)
        : undefined
      const turnSystemContext = params.knowledgeContext
        ? [initialContext, params.knowledgeContext].filter(Boolean).join('\n\n')
        : initialContext

      const promptBlocks = await buildAcpPromptBlocks({
        cwd: params.cwd,
        text: params.text,
        systemContext: turnSystemContext,
        attachments: params.attachments,
        skills: params.skills,
        mentions: params.mentions,
        nativeCommand: params.nativeCommand,
        knownCommandNames: knownCmds,
        allowResourceLinks: true
      })

      if (params.signal?.aborted) {
        rt.activeTurn = null
        params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
        return
      }
      try {
        promptRes = (await rt.client.request(
          'session/prompt',
          { sessionId: acpSessionId, prompt: promptBlocks },
          promptTimeout
        )) as { usage?: Record<string, unknown> } | null
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        const usedResourceLink = promptBlocks.some((b) => b.type === 'resource_link')
        if (usedResourceLink && isUnsupportedResourceLinkError(msg)) {
          const fallbackBlocks = await buildAcpPromptBlocks({
            cwd: params.cwd,
            text: params.text,
            systemContext: turnSystemContext,
            attachments: params.attachments,
            skills: params.skills,
            mentions: params.mentions,
            nativeCommand: params.nativeCommand,
            knownCommandNames: knownCmds,
            allowResourceLinks: false
          })
          if (params.signal?.aborted) {
            rt.activeTurn = null
            params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
            return
          }
          promptRes = (await rt.client.request(
            'session/prompt',
            { sessionId: acpSessionId, prompt: fallbackBlocks },
            promptTimeout
          )) as { usage?: Record<string, unknown> } | null
        } else {
          throw firstErr
        }
      }

      if (promptRes?.usage && rt.activeTurn) {
        const inputTokens =
          typeof promptRes.usage.inputTokens === 'number' ? promptRes.usage.inputTokens : undefined
        const cachedTokens =
          typeof promptRes.usage.cachedReadTokens === 'number'
            ? promptRes.usage.cachedReadTokens
            : undefined
        const rawPromptOccupied =
          inputTokens !== undefined || cachedTokens !== undefined
            ? (inputTokens ?? 0) + (cachedTokens ?? 0)
            : Number(promptRes.usage.totalTokens ?? promptRes.usage.used ?? 0)
        // Prefer single-invocation usage_update snapshot when present; otherwise prevent
        // multi-step tool loops from inflating summed promptRes.usage into false auto-compact triggers.
        const stepCount = Math.max(1, rt.activeTurn.startedTools.size + 1)
        const singleInvocationOccupied =
          typeof rt.activeTurn.lastUsageUpdateUsed === 'number' && rt.activeTurn.lastUsageUpdateUsed > 0
            ? rt.activeTurn.lastUsageUpdateUsed
            : stepCount > 1 && rawPromptOccupied > 0
              ? Math.round(rawPromptOccupied / stepCount)
              : rawPromptOccupied
        const liveSize = Number(
          promptRes.usage.contextWindow ??
            promptRes.usage.size ??
            rt.activeTurn.lastUsageUpdateWindow ??
            rt.lastContextWindow ??
            0
        )
        const resolvedSize = resolveContextWindow3Tier({
          liveContextWindow: liveSize > 0 ? liveSize : null,
          modelId: params.modelId ?? rt.appliedModelId ?? this.cachedCatalog?.defaultModelId,
          catalog: this.cachedCatalog
        })
        if (liveSize > 0) {
          rt.lastContextWindow = liveSize
        }
        if (singleInvocationOccupied > 0) {
          const effectiveWindow = resolvedSize ?? 0
          rt.activeTurn.callbacks.onEvent({
            type: 'usage_updated',
            sessionId: params.sessionId,
            usage: {
              usedTokens: singleInvocationOccupied,
              contextWindow: effectiveWindow,
              inputTokens,
              outputTokens:
                typeof promptRes.usage.outputTokens === 'number'
                  ? promptRes.usage.outputTokens
                  : undefined,
              cachedTokens,
              percent:
                effectiveWindow > 0
                  ? Math.min(100, Math.max(0, Math.round((singleInvocationOccupied / effectiveWindow) * 100)))
                  : 0
            }
          })
        }
      }

      this.closeActiveThinking(rt)
      if (shouldInjectInitialContext && initialContext) {
        rt.needsPostCompactContextRefresh = false
      }
      const finished = rt.activeTurn
      rt.activeTurn = null
      const completedNow = Date.now()
      rt.lastUsedAt = completedNow
      rt.lastTurnCompletedAt = completedNow
      if (finished) {
        finished.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          turnId: finished.turnId,
          messageId: finished.messageId,
          stopped: promptRes?.stopReason === 'cancelled',
          durationMs: Math.max(0, completedNow - finished.startedAtMs)
        })
      }
    } catch (err) {
      this.closeActiveThinking(rt)
      const message = err instanceof Error ? err.message : String(err)
      const failedTurn = rt.activeTurn
      rt.activeTurn = null
      const failedNow = Date.now()
      rt.lastUsedAt = failedNow
      rt.lastTurnCompletedAt = failedNow
      if (failedTurn) {
        failedTurn.callbacks.onEvent({
          type: 'turn_failed',
          sessionId: params.sessionId,
          turnId: failedTurn.turnId,
          messageId: failedTurn.messageId,
          error: message
        })
      }
    } finally {
      params.onUsage?.(this.kind, params.modelId, readTokenUsage(promptRes?.usage))
      rt.lastUsedAt = Date.now()
    }
  }

  public async steer(sessionId: string, input: SendMessageInput): Promise<string> {
    const rt = this.runtimes.get(sessionId)
    const turn = rt?.activeTurn
    if (!rt || !turn || turn.acpSessionId !== rt.acpSessionId) throw new Error(tMain('adapter.error.processNotRunning'))
    const prompt = await buildAcpPromptBlocks({
      cwd: rt.cwd, text: input.text, attachments: input.attachments, mentions: input.mentions,
      skills: input.skills, knownCommandNames: this.knownCommandNames(rt), allowResourceLinks: true
    })
    if (rt.activeTurn !== turn) throw new Error(tMain('adapter.error.processNotRunning'))
    await rt.client.request('session/prompt', { sessionId: turn.acpSessionId, prompt }, 0)
    return turn.messageId
  }

  public async abortTurn(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent

    for (const [approvalId, pending] of rt.pendingApprovals) {
      rt.pendingApprovals.delete(approvalId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      emit({
        type: 'approval_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        approvalId,
        status: 'denied',
        chosenOption: 'cancelled'
      })
    }

    for (const [questionId, pending] of rt.pendingQuestions) {
      rt.pendingQuestions.delete(questionId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      emit({
        type: 'ask_question_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        questionId,
        status: 'cancelled'
      })
    }

    for (const child of rt.subagents.values()) {
      this.closeSubagentActiveThinking(rt, child)
      if (!TERMINAL_ACP_SUBAGENT_STATUSES.has(child.status.toLowerCase())) {
        child.status = 'cancelled'
        const cancelTargetId = !child.synthetic ? child.id : child.realSessionId
        if (cancelTargetId && rt.client.isAlive) {
          rt.client.notify('session/cancel', { sessionId: cancelTargetId })
        }
        const messageId = child.messageId || rt.activeTurn?.messageId
        if (messageId) {
          emit({
            type: 'subagent_updated',
            sessionId,
            messageId,
            agent: {
              id: child.id,
              source: 'native',
              agentType: this.kind,
              status: 'cancelled',
              updatedAt: new Date().toISOString()
            }
          })
        }
      }
    }

    if (rt.acpSessionId) {
      rt.client.notify('session/cancel', { sessionId: rt.acpSessionId })
    }
  }

  public async cancelSubagent(sessionId: string, subagentId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    const child = this.resolveSubagent(rt, subagentId)
    const canonicalId = child?.id ?? subagentId

    for (const [approvalId, pending] of rt.pendingApprovals) {
      if (pending.subagentId !== canonicalId && pending.subagentId !== subagentId) continue
      rt.pendingApprovals.delete(approvalId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      emit({
        type: 'approval_resolved',
        sessionId,
        subagentId: pending.subagentId,
        approvalId,
        status: 'denied',
        chosenOption: 'cancelled'
      })
    }

    for (const [questionId, pending] of rt.pendingQuestions) {
      if (pending.subagentId !== canonicalId && pending.subagentId !== subagentId) continue
      rt.pendingQuestions.delete(questionId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      emit({
        type: 'ask_question_resolved',
        sessionId,
        subagentId: pending.subagentId,
        questionId,
        status: 'cancelled'
      })
    }

    if (child) {
      this.closeSubagentActiveThinking(rt, child)
      child.status = 'cancelled'
    }

    const cancelTargetId = child ? (!child.synthetic ? child.id : child.realSessionId) : subagentId
    if (rt.client.isAlive && cancelTargetId) {
      rt.client.notify('session/cancel', { sessionId: cancelTargetId })
    }

    const messageId = child?.messageId ?? rt.activeTurn?.messageId
    if (messageId) {
      emit({
        type: 'subagent_updated',
        sessionId,
        messageId,
        agent: {
          id: canonicalId,
          source: 'native',
          agentType: this.kind,
          status: 'cancelled',
          updatedAt: new Date().toISOString()
        }
      })
    }
  }

  public async respondApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return { ok: false, error: tMain('adapter.error.processNotRunning') }
    rt.lastUsedAt = Date.now()
    const pending = rt.pendingApprovals.get(approvalId)
    if (!pending) return { ok: false, error: tMain('adapter.error.approvalExpired') }
    rt.pendingApprovals.delete(approvalId)

    let chosen = pending.options.find((o) => o.optionId === decision)
    if (!chosen) {
      if (decision === 'allow_always') {
        chosen =
          pending.options.find((o) => o.kind === 'allow_always') ??
          pending.options.find((o) => o.kind === 'allow_once')
      } else if (decision === 'allow_once') {
        chosen =
          pending.options.find((o) => o.kind === 'allow_once') ??
          pending.options.find((o) => o.kind === 'allow_always')
      } else {
        chosen =
          pending.options.find((o) => o.kind === 'reject_once') ??
          pending.options.find((o) => o.kind === 'reject_always')
      }
    }

    const approved = Boolean(
      chosen && (chosen.kind === 'allow_once' || chosen.kind === 'allow_always')
    )
    if (chosen) {
      pending.resolve({ outcome: { outcome: 'selected', optionId: chosen.optionId } })
    } else {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }

    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    emit({
      type: 'approval_resolved',
      sessionId,
      ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
      approvalId,
      status: approved ? 'approved' : 'denied',
      chosenOption: chosen?.optionId ?? decision
    })
    return { ok: true }
  }

  public async respondAskQuestion(
    sessionId: string,
    questionId: string,
    input: RespondAskQuestionInput
  ): Promise<{ ok: boolean; error?: string }> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return { ok: false, error: tMain('adapter.error.processNotRunning') }
    rt.lastUsedAt = Date.now()
    const pending = rt.pendingQuestions.get(questionId)
    if (!pending) return { ok: false, error: tMain('adapter.error.questionExpired') }
    rt.pendingQuestions.delete(questionId)
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent

    if (input.cancelled) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      emit({
        type: 'ask_question_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        questionId,
        status: 'cancelled'
      })
      return { ok: true }
    }

    const chosen =
      (input.optionId ? pending.options.find((o) => o.optionId === input.optionId) : undefined) ??
      pending.options[0]

    if (chosen) {
      pending.resolve({ outcome: { outcome: 'selected', optionId: chosen.optionId } })
    } else {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }

    emit({
      type: 'ask_question_resolved',
      sessionId,
      ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
      questionId,
      status: 'answered',
      answerText: input.freeText?.trim() || chosen?.label,
      chosenOptionId: chosen?.optionId
    })
    return { ok: true }
  }

  public async closeSession(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    this.runtimes.delete(sessionId)
    if (this.runtimes.size === 0) {
      this.stopIdleSweepTimer()
    }
    for (const [, pending] of rt.pendingApprovals) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    rt.pendingApprovals.clear()
    for (const [, pending] of rt.pendingQuestions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
    rt.pendingQuestions.clear()
    rt.subagents.clear()
    rt.subagentAliases.clear()
    await rt.client.dispose()
    if (rt.overlayGeminiDir) {
      await rm(rt.overlayGeminiDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  public async closeIdleRuntimes(): Promise<void> {
    this.cachedCatalog = null
    this.cachedCatalogEnvFingerprint = null
    this.cachedCapabilities = null
    this.cachedCapabilitiesScope = null
    const idleIds: string[] = []
    for (const [sessionId, rt] of Array.from(this.runtimes.entries())) {
      if (this.isRuntimeIdle(rt)) {
        idleIds.push(sessionId)
      }
    }
    await Promise.allSettled(idleIds.map((id) => this.closeSession(id)))
  }

  public async disposeAll(): Promise<void> {
    this.stopIdleSweepTimer()
    const ids = Array.from(this.runtimes.keys())
    await Promise.allSettled(ids.map((id) => this.closeSession(id)))
  }

  private async syncAcpModeAndModel(
    rt: AcpSessionRuntime,
    permissionMode: PermissionMode,
    modelId: string | null,
    reasoningEffort: ReasoningEffort | null
  ): Promise<void> {
    if (!rt.acpSessionId || !rt.client.isAlive) return

    if (this.kind !== 'antigravity') {
      // A group mention can select OpenCode without an explicit model. Apply
      // the same connected default as the picker, not the public CLI default.
      if (this.kind === 'opencode' && !modelId) {
        const catalog = await this.getModelCatalog(rt.cwd)
        const current = acpModelCatalog('opencode', rt.options).defaultModelId
        modelId = catalog.models.some(model => model.id === current) ? current : catalog.defaultModelId
        if (!modelId) throw new Error(getMainLocale().startsWith('zh')
          ? '请先在 OpenCode 中连接模型服务商。' : 'Connect a provider in OpenCode first.')
      }
      rt.appliedModeId = await applyAcpOptions(this.kind, rt.client, rt.acpSessionId, rt.options, permissionMode, modelId, reasoningEffort)
      if (modelId && modelId !== rt.appliedModelId) rt.lastContextWindow = undefined
      rt.appliedModelId = modelId
      return
    }
    const modeId = mapPermissionToAgyModeId(permissionMode)
    if (rt.appliedModeId !== modeId) {
      try {
        await rt.client.request('session/set_mode', { sessionId: rt.acpSessionId, modeId }, 10_000)
        rt.appliedModeId = modeId
      } catch {
        // Non-fatal if older agy ignores mode
      }
    }

    if (modelId) {
      const cleanModelId = modelId.split('|')[0]?.trim() || modelId
      const modelKey = `${cleanModelId}|${reasoningEffort ?? ''}`
      if (rt.appliedModelKey !== modelKey) {
        if (rt.appliedModelId !== cleanModelId) {
          // Clear stale cached context window across live model switches (e.g. Gemini 1M <-> Claude 200k)
          rt.lastContextWindow = undefined
        }
        const fam = this.cachedCatalog?.models.find((m) => m.id === cleanModelId)
        const concreteModelId =
          reasoningEffort && fam?.variantMap?.[reasoningEffort]
            ? fam.variantMap[reasoningEffort]!
            : fam?.defaultEffort && fam.variantMap?.[fam.defaultEffort]
              ? fam.variantMap[fam.defaultEffort]!
              : cleanModelId

        try {
          await rt.client.request(
            'session/set_model',
            { sessionId: rt.acpSessionId, modelId: concreteModelId },
            10_000
          )
          rt.appliedModelId = cleanModelId
          rt.appliedModelKey = modelKey
        } catch {
          // Fallback to config options
          await rt.client
            .request(
              'session/set_config_option',
              { sessionId: rt.acpSessionId, configId: 'model', value: cleanModelId },
              10_000
            )
            .catch(() => undefined)
          if (reasoningEffort) {
            await rt.client
              .request(
                'session/set_config_option',
                { sessionId: rt.acpSessionId, configId: 'thought_level', value: reasoningEffort },
                10_000
              )
              .catch(() => undefined)
          }
          rt.appliedModelId = cleanModelId
          rt.appliedModelKey = modelKey
        }
      }
    }
  }

  private async ensureRuntime(params: AgentSendTurnParams): Promise<AcpSessionRuntime> {
    const bin = this.resolveBinary()
    const extraEnv = this.resolveExtraEnv()
    const agyIso = this.resolveAgyIsolation(params.runtimeIsolation, {
      allowPersonal: params.knowledgeMcp?.allowPersonal
    })
    const accountKey = this.resolveAccountKey()
    const desiredOverlayDir = agyIso
      ? getAgySessionOverlayDir(agyIso.baseGeminiDir, params.sessionId)
      : null
    const desiredEnvFp = envFingerprintOf(bin, extraEnv, agyIso?.baseGeminiDir, accountKey)
    const desiredFp = runtimeFingerprintOf(
      params.mcpEnv,
      bin,
      extraEnv,
      desiredOverlayDir,
      params.browserMcp,
      params.workbenchMcp,
      accountKey,
      params.knowledgeMcp,
      params.subagentMcp,
      params.computerMcp
    ) + JSON.stringify(params.additionalDirectories ?? [])
    const existing = this.runtimes.get(params.sessionId)
    // Reuse a warm process only within the same account.
    if (
      params.preserveWarmSessionMode &&
      existing &&
      existing.envFingerprint === desiredEnvFp &&
      existing.client.isAlive &&
      existing.cwd === params.cwd &&
      existing.acpSessionId &&
      (!params.externalThreadId || existing.acpSessionId === params.externalThreadId)
    ) {
      if (!params.knowledgeExtractionOnly && !params.declineAllApprovals) {
        existing.onEvent = params.callbacks.onEvent
      }
      existing.hasKnowledgeMcp = existing.hasKnowledgeMcp || Boolean(params.knowledgeMcp || params.mcpEnv)
      existing.hasTboatMcp = existing.hasTboatMcp || Boolean(params.mcpEnv)
      existing.hasComputerMcp = existing.hasComputerMcp || Boolean(params.computerMcp)
      existing.hasWorkbenchMcp = existing.hasWorkbenchMcp || Boolean(params.workbenchMcp)
      existing.hasSubagentMcp = existing.hasSubagentMcp || Boolean(params.subagentMcp)
      existing.lastUsedAt = Date.now()
      return existing
    }
    // Zero process respawn when switching modes, models, or when skills update in background!
    if (
      existing &&
      existing.client.isAlive &&
      existing.cwd === params.cwd &&
      existing.runtimeFingerprint === desiredFp
    ) {
      if (!params.knowledgeExtractionOnly && !params.declineAllApprovals) {
        existing.onEvent = params.callbacks.onEvent
      }
      existing.hasKnowledgeMcp = Boolean(params.knowledgeMcp || params.mcpEnv)
      existing.hasTboatMcp = Boolean(params.mcpEnv)
      existing.hasComputerMcp = Boolean(params.computerMcp)
      existing.hasWorkbenchMcp = Boolean(params.workbenchMcp)
      existing.hasSubagentMcp = Boolean(params.subagentMcp)
      existing.lastUsedAt = Date.now()
      return existing
    }

    if (existing) {
      await this.closeSession(params.sessionId)
    }

    await this.evictOverflowIdleRuntimes(params.sessionId)

    const acpArgs = acpArguments(this.kind, this.getSettings?.())
    if (this.kind === 'antigravity') {
      for (const dir of params.additionalDirectories ?? []) acpArgs.push('--add-dir', dir)
    }
    const usesEagerConfigFile = Boolean(agyIso && params.knowledgeMcp)
    const usesEagerSubagentConfigFile = Boolean(agyIso && params.subagentMcp)
    let preparedOverlay: PreparedAgySessionOverlay | null = null
    if (agyIso) {
      preparedOverlay = await prepareAgySessionOverlayDir({
        sessionId: params.sessionId,
        baseGeminiDir: agyIso.baseGeminiDir,
        sharedAgyGeminiDir: agyIso.sharedAgyGeminiDir,
        agyAppDataDirName: agyIso.agyAppDataDirName,
        knowledgeMcp: params.knowledgeMcp,
        subagentMcp: params.subagentMcp
      })
      if (!this.cleanedOverlayRoots.has(agyIso.baseGeminiDir)) {
        this.cleanedOverlayRoots.add(agyIso.baseGeminiDir)
        const activeOverlays = new Set<string>([path.resolve(preparedOverlay.overlayDir)])
        for (const liveRt of this.runtimes.values()) {
          if (liveRt.overlayGeminiDir) activeOverlays.add(path.resolve(liveRt.overlayGeminiDir))
        }
        void cleanupStaleAgySessionOverlays(agyIso.baseGeminiDir, activeOverlays).catch(() => undefined)
      }
      acpArgs.push(
        '--gemini-dir',
        preparedOverlay.overlayDir,
        '--app-data-dir',
        agyIso.agyAppDataDirName
      )
    }

    // Keep TBOAT_MCP_*, TBOAT_BROWSER_*, and AGY_CLI_DISABLE_AUTO_UPDATE authoritative over user extra env
    const env = buildAugmentedEnv({
      ...extraEnv,
      ...(params.mcpEnv
        ? {
            TBOAT_MCP_URL: params.mcpEnv.TBOAT_MCP_URL,
            TBOAT_MCP_TOKEN: params.mcpEnv.TBOAT_MCP_TOKEN
          }
        : {}),
      ...(params.browserMcp
        ? {
            TBOAT_BROWSER_URL: params.browserMcp.baseUrl,
            TBOAT_BROWSER_TOKEN: params.browserMcp.token
          }
        : {}),
      ...(params.computerMcp
        ? {
            TBOAT_COMPUTER_URL: params.computerMcp.baseUrl,
            TBOAT_COMPUTER_TOKEN: params.computerMcp.token,
            ...(params.computerMcp.sessionId
              ? { TBOAT_COMPUTER_SESSION_ID: params.computerMcp.sessionId }
              : {})
          }
        : {}),
      ...(params.workbenchMcp
        ? {
            TBOAT_WORKBENCH_URL: params.workbenchMcp.baseUrl,
            TBOAT_WORKBENCH_TOKEN: params.workbenchMcp.token
          }
        : {})
    })
    for (const rawBinDir of [params.browserMcp?.binDir, params.computerMcp?.binDir]) {
      const binDir = rawBinDir?.trim()
      if (!binDir) continue
      const currentPath = env.PATH ?? ''
      const segments = currentPath
        .split(path.delimiter)
        .filter((s) => s.length > 0 && s !== binDir)
      env.PATH = [binDir, ...segments].join(path.delimiter)
    }

    params.signal?.throwIfAborted()
    let rtRef: AcpSessionRuntime | null = null
    const client = new JsonRpcStdioClient({
      command: bin,
      args: acpArgs,
      cwd: params.cwd,
      env,
      onNotification: (notif) => {
        if (rtRef) this.handleNotification(rtRef, notif)
      },
      onRequest: async (req) => {
        if (!rtRef) return { outcome: { outcome: 'cancelled' } }
        return this.handleServerRequest(rtRef, req)
      },
      onExit: () => {
        if (!rtRef) return
        if (this.runtimes.get(params.sessionId) === rtRef) {
          this.runtimes.delete(params.sessionId)
          if (this.runtimes.size === 0) {
            this.stopIdleSweepTimer()
          }
        }
        const emit = rtRef.activeTurn?.callbacks.onEvent ?? rtRef.onEvent
        for (const [approvalId, pending] of Array.from(rtRef.pendingApprovals.entries())) {
          rtRef.pendingApprovals.delete(approvalId)
          try {
            emit({
              type: 'approval_resolved',
              sessionId: rtRef.sessionId,
              ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
              approvalId,
              status: 'denied',
              chosenOption: 'cancelled'
            })
          } catch {
            // Best-effort cleanup event emission during process exit
          }
          pending.resolve({ outcome: { outcome: 'cancelled' } })
        }
        rtRef.pendingApprovals.clear()
        for (const [questionId, pending] of Array.from(rtRef.pendingQuestions.entries())) {
          rtRef.pendingQuestions.delete(questionId)
          try {
            emit({
              type: 'ask_question_resolved',
              sessionId: rtRef.sessionId,
              ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
              questionId,
              status: 'cancelled'
            })
          } catch {
            // Best-effort cleanup event emission during process exit
          }
          pending.resolve({ outcome: { outcome: 'cancelled' } })
        }
        rtRef.pendingQuestions.clear()
        rtRef.subagents.clear()
        rtRef.subagentAliases.clear()
      }
    })

    const rt: AcpSessionRuntime = {
      sessionId: params.sessionId,
      client,
      acpSessionId: null,
      supportsSessionClose: false,
      supportsResume: false,
      supportsFork: false,
      supportsAdditionalDirectories: false,
      options: {},
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      appliedModeId: null,
      appliedModelId: null,
      appliedModelKey: null,
      hasKnowledgeMcp: Boolean(params.knowledgeMcp || params.mcpEnv),
      hasTboatMcp: Boolean(params.mcpEnv),
      hasComputerMcp: Boolean(params.computerMcp),
      hasWorkbenchMcp: Boolean(params.workbenchMcp),
      hasSubagentMcp: Boolean(params.subagentMcp),
      usesEagerConfigFile,
      usesEagerSubagentConfigFile,
      agyGeminiDir: preparedOverlay?.overlayDir ?? agyIso?.agyGeminiDir ?? null,
      overlayGeminiDir: preparedOverlay?.overlayDir ?? null,
      skillsBaseDir: preparedOverlay ? preparedOverlay.skillsBaseDir : (agyIso?.agyGeminiDir ?? null),
      runtimeFingerprint: desiredFp,
      envFingerprint: desiredEnvFp,
      lastUsedAt: Date.now(),
      lastTurnCompletedAt: Date.now(),
      initializing: true,
      suppressUpdates: false,
      availableCommands: [],
      onEvent: params.callbacks.onEvent,
      activeTurn: null,
      abandonedForkIds: new Set(),
      subagents: new Map(),
      subagentAliases: new Map(),
      pendingApprovals: new Map(),
      pendingQuestions: new Map()
    }
    rtRef = rt
    this.runtimes.set(params.sessionId, rt)
    this.ensureIdleSweepTimer()

    try {
      const initialized = await client.request<{
        agentCapabilities?: { quota?: object; sessionCapabilities?: { close?: object; resume?: object; fork?: object; additionalDirectories?: object } }
      }>(
        'initialize',
        this.initializeParams(),
        20_000
      )
      const capabilities = initialized?.agentCapabilities?.sessionCapabilities
      rt.supportsQuota = Boolean(initialized?.agentCapabilities?.quota)
      rt.supportsSessionClose = Boolean(capabilities?.close)
      rt.supportsResume = Boolean(capabilities?.resume)
      rt.supportsFork = this.kind === 'antigravity' || Boolean(capabilities?.fork)
      rt.supportsAdditionalDirectories = Boolean(capabilities?.additionalDirectories)
      rt.initializing = false
      rt.lastUsedAt = Date.now()
      return rt
    } catch (err) {
      await this.closeSession(params.sessionId)
      throw err
    }
  }

  private async ensureAcpSession(
    rt: AcpSessionRuntime,
    params: AgentSendTurnParams
  ): Promise<{ sessionId: string; createdFresh: boolean }> {
    if (params.resetThread) {
      rt.acpSessionId = null
      rt.appliedModeId = null
      rt.appliedModelId = null
      rt.appliedModelKey = null
      rt.lastContextWindow = undefined
      rt.needsPostCompactContextRefresh = false
      rt.subagents.clear()
      rt.subagentAliases.clear()
    } else if (
      params.externalThreadId &&
      rt.acpSessionId &&
      rt.acpSessionId !== params.externalThreadId
    ) {
      // Switching to a different cached ACP session on the same warm runtime (e.g. utility LRU switch)
      rt.acpSessionId = null
      rt.appliedModeId = null
      rt.appliedModelId = null
      rt.appliedModelKey = null
      rt.lastContextWindow = undefined
      rt.needsPostCompactContextRefresh = false
      rt.subagents.clear()
      rt.subagentAliases.clear()
    }
    if (rt.acpSessionId) return { sessionId: rt.acpSessionId, createdFresh: false }

    const mcpServers = buildAcpMcpServers(
      params.mcpEnv,
      params.browserMcp,
      params.workbenchMcp,
      params.knowledgeMcp,
      {
        includeKnowledgeInAcp: !rt.usesEagerConfigFile,
        includeSubagentInAcp: !rt.usesEagerSubagentConfigFile
      },
      params.subagentMcp,
      params.computerMcp
    )

    const sessionParams = {
      cwd: params.cwd,
      mcpServers,
      ...(rt.supportsAdditionalDirectories && params.additionalDirectories?.length
        ? { additionalDirectories: params.additionalDirectories } : {})
    }
    if (params.externalThreadId) {
      rt.suppressUpdates = true
      try {
        const loaded = await rt.client.request<AcpSessionOptions | null>(
          rt.supportsResume ? 'session/resume' : 'session/load',
          { ...sessionParams, sessionId: params.externalThreadId }, 20_000
        )
        if (this.kind === 'hermes' && loaded === null) throw new ThreadResumeMissError(params.externalThreadId)
        rt.options = loaded ?? {}
        rt.acpSessionId = params.externalThreadId
        params.callbacks.onExternalThreadId(params.externalThreadId)
        return { sessionId: params.externalThreadId, createdFresh: false }
      } catch (err) {
        if (err instanceof JsonRpcError && err.code === -32000) throw err
        if (params.failOnResumeMiss) {
          throw new ThreadResumeMissError(
            params.externalThreadId,
            `Failed to resume ${agentName(this.kind)} session ${params.externalThreadId}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
        // Fallback transparently to session/new if expired
      } finally {
        rt.suppressUpdates = false
      }
    }

    const created = await rt.client.request<AcpSessionOptions & { sessionId: string }>(
      'session/new', sessionParams, 20_000
    )
    if (!created?.sessionId) throw new Error(this.kind === 'antigravity'
      ? tMain('adapter.error.agyNoSessionId') : `${agentName(this.kind)}: missing ACP sessionId`)
    rt.options = created
    // Session data omits Cursor's per-model effort and bypasses OpenCode/custom login checks.
    const parsedCatalog = this.kind === 'cursor' || this.kind === 'opencode' || isCustomAgentKind(this.kind)
      ? null : this.parseCatalog(created)
    if (parsedCatalog?.models.length) {
      if (this.cachedCatalogEnvFingerprint === rt.envFingerprint) {
        parsedCatalog.authStatus = this.cachedCatalog?.authStatus
      }
      this.cachedCatalog = parsedCatalog
      this.cachedCatalogEnvFingerprint = rt.envFingerprint
      this.cachedCatalogFetchedAtMs = Date.now()
    }

    const id = created.sessionId
    rt.acpSessionId = id
    params.callbacks.onExternalThreadId(id)
    return { sessionId: id, createdFresh: true }
  }

  private closeActiveThinking(rt: AcpSessionRuntime): void {
    const turn = rt.activeTurn
    if (!turn || !turn.activeThinkingId) return
    const blockId = turn.activeThinkingId
    turn.activeThinkingId = null
    turn.callbacks.onEvent({
      type: 'thinking_completed',
      sessionId: rt.sessionId,
      messageId: turn.messageId,
      blockId
    })
  }

  private closeSubagentActiveThinking(rt: AcpSessionRuntime, child: AcpSubagentState): void {
    if (!child.activeThinkingId) return
    const blockId = child.activeThinkingId
    child.activeThinkingId = null
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    emit({
      type: 'thinking_completed',
      sessionId: rt.sessionId,
      messageId: child.messageId,
      subagentId: child.id,
      blockId
    })
  }

  private resolveSubagent(
    rt: AcpSessionRuntime,
    rawId: string | null | undefined
  ): AcpSubagentState | null {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id || rt.abandonedForkIds.has(id)) return null
    const direct = rt.subagents.get(id)
    if (direct) return direct
    const aliasedId = rt.subagentAliases.get(id)
    if (!aliasedId || rt.abandonedForkIds.has(aliasedId)) return null
    return rt.subagents.get(aliasedId) ?? null
  }

  private registerSubagentAlias(
    rt: AcpSessionRuntime,
    aliasId: string | null | undefined,
    canonicalId: string
  ): void {
    const alias = typeof aliasId === 'string' ? aliasId.trim() : ''
    if (
      !alias ||
      alias === canonicalId ||
      alias === rt.acpSessionId ||
      alias === rt.activeTurn?.acpSessionId ||
      rt.abandonedForkIds.has(alias) ||
      rt.subagents.has(alias)
    ) {
      return
    }
    rt.subagentAliases.set(alias, canonicalId)
  }

  private extractExplicitParentToolRefFromMeta(
    meta: Record<string, unknown> | undefined
  ): string | null {
    if (!meta) return null
    const claudeMeta =
      meta.claudeCode && typeof meta.claudeCode === 'object' && !Array.isArray(meta.claudeCode)
        ? (meta.claudeCode as Record<string, unknown>)
        : undefined
    const subagentMeta =
      meta.subagent && typeof meta.subagent === 'object' && !Array.isArray(meta.subagent)
        ? (meta.subagent as Record<string, unknown>)
        : undefined
    const agyMeta =
      meta.antigravity && typeof meta.antigravity === 'object' && !Array.isArray(meta.antigravity)
        ? (meta.antigravity as Record<string, unknown>)
        : meta.agy && typeof meta.agy === 'object' && !Array.isArray(meta.agy)
          ? (meta.agy as Record<string, unknown>)
          : undefined
    return (
      readFirstString(claudeMeta, ['parent_tool_use_id', 'parentToolUseId']) ??
      readFirstString(subagentMeta, [
        'parent_tool_use_id',
        'parentToolUseId',
        'parent_tool_call_id',
        'parentToolCallId'
      ]) ??
      readFirstString(agyMeta, [
        'parent_tool_use_id',
        'parentToolUseId',
        'parent_tool_call_id',
        'parentToolCallId'
      ]) ??
      readFirstString(meta, [
        'parent_tool_use_id',
        'parentToolUseId',
        'parent_tool_call_id',
        'parentToolCallId'
      ]) ??
      null
    )
  }

  private extractChildRefFromMeta(
    meta: Record<string, unknown> | undefined
  ): string | null {
    if (!meta) return null
    const explicitParent = this.extractExplicitParentToolRefFromMeta(meta)
    if (explicitParent) return explicitParent
    const subagentMeta =
      meta.subagent && typeof meta.subagent === 'object' && !Array.isArray(meta.subagent)
        ? (meta.subagent as Record<string, unknown>)
        : undefined
    const agyMeta =
      meta.antigravity && typeof meta.antigravity === 'object' && !Array.isArray(meta.antigravity)
        ? (meta.antigravity as Record<string, unknown>)
        : meta.agy && typeof meta.agy === 'object' && !Array.isArray(meta.agy)
          ? (meta.agy as Record<string, unknown>)
          : undefined
    return (
      readFirstString(subagentMeta, [
        'subagentSessionId',
        'subagent_session_id',
        'childSessionId',
        'child_session_id',
        'subagentId',
        'subagent_id',
        'sessionId',
        'session_id',
        'conversationId',
        'conversation_id',
        'id'
      ]) ??
      readFirstString(agyMeta, [
        'subagentSessionId',
        'subagent_session_id',
        'childSessionId',
        'child_session_id',
        'subagentId',
        'subagent_id'
      ]) ??
      readFirstString(meta, [
        'subagentSessionId',
        'subagent_session_id',
        'childSessionId',
        'child_session_id',
        'subagentId',
        'subagent_id'
      ]) ??
      null
    )
  }

  private extractReferencedChildSessionId(
    meta: Record<string, unknown> | undefined,
    rawInput: Record<string, unknown> | undefined,
    rawOutput: Record<string, unknown> | undefined,
    allowGenericSessionKeys: boolean
  ): string | null {
    const subagentMeta =
      meta?.subagent && typeof meta.subagent === 'object' && !Array.isArray(meta.subagent)
        ? (meta.subagent as Record<string, unknown>)
        : undefined
    const agyMeta =
      meta?.antigravity && typeof meta.antigravity === 'object' && !Array.isArray(meta.antigravity)
        ? (meta.antigravity as Record<string, unknown>)
        : meta?.agy && typeof meta.agy === 'object' && !Array.isArray(meta.agy)
          ? (meta.agy as Record<string, unknown>)
          : undefined
    const strictKeys = [
      'subagentSessionId',
      'subagent_session_id',
      'childSessionId',
      'child_session_id'
    ]
    const spawnKeys = [
      ...strictKeys,
      'subagentId',
      'subagent_id',
      'sessionId',
      'session_id',
      'conversationId',
      'conversation_id'
    ]
    const keys = allowGenericSessionKeys ? spawnKeys : strictKeys
    return (
      readFirstString(subagentMeta, allowGenericSessionKeys ? [...spawnKeys, 'id'] : strictKeys) ??
      readFirstString(agyMeta, keys) ??
      readFirstString(meta, allowGenericSessionKeys ? [...strictKeys, 'subagentId', 'subagent_id'] : strictKeys) ??
      readFirstString(rawOutput, keys) ??
      (allowGenericSessionKeys ? readFirstString(rawInput, [...strictKeys, 'subagentId', 'subagent_id']) : undefined) ??
      null
    )
  }

  private updateRegisteredSubagent(
    rt: AcpSessionRuntime,
    child: AcpSubagentState,
    opts: {
      parentSubagentId?: string | null
      title?: string | null
      description?: string | null
      role?: string | null
      model?: string
      cwd?: string | null
      status?: string
      error?: string | null
      message?: string | null
      synthetic?: boolean
      realSessionId?: string | null
    },
    emit: (event: AgentStreamEvent) => void
  ): AcpSubagentState {
    rt.lastUsedAt = Date.now()
    if (opts.parentSubagentId !== undefined) child.parentSubagentId = opts.parentSubagentId
    if (opts.title !== undefined) child.title = opts.title
    if (opts.description !== undefined) child.description = opts.description
    if (opts.role !== undefined) child.role = opts.role
    if (opts.model !== undefined) child.model = opts.model
    if (opts.cwd !== undefined) child.cwd = opts.cwd
    if (opts.status !== undefined) child.status = opts.status
    if (opts.synthetic !== undefined) child.synthetic = opts.synthetic
    if (opts.realSessionId !== undefined) child.realSessionId = opts.realSessionId

    if (opts.status && TERMINAL_ACP_SUBAGENT_STATUSES.has(opts.status.toLowerCase())) {
      this.closeSubagentActiveThinking(rt, child)
    }

    const agentPatch: NativeSubagent = {
      id: child.id,
      source: 'native',
      agentType: this.kind,
      ...(opts.parentSubagentId !== undefined ? { parentSubagentId: opts.parentSubagentId } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.description !== undefined ? { description: opts.description } : {}),
      ...(opts.role !== undefined ? { role: opts.role } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      ...(opts.error !== undefined ? { error: opts.error } : {}),
      ...(opts.message !== undefined ? { message: opts.message } : {}),
      updatedAt: new Date().toISOString()
    }
    emit({
      type: 'subagent_updated',
      sessionId: rt.sessionId,
      messageId: child.messageId,
      agent: agentPatch
    })
    return child
  }

  private registerOrUpdateSubagent(
    rt: AcpSessionRuntime,
    turn: ActiveAcpTurn,
    opts: {
      id: string
      parentSubagentId?: string | null
      title?: string | null
      description?: string | null
      role?: string | null
      model?: string
      cwd?: string | null
      status?: string
      error?: string | null
      message?: string | null
      synthetic?: boolean
      realSessionId?: string | null
    }
  ): AcpSubagentState | null {
    if (turn.declineAllApprovals || turn.knowledgeExtractionOnly) return null
    const id = opts.id.trim()
    if (!id || id === turn.acpSessionId || id === rt.acpSessionId || rt.abandonedForkIds.has(id)) return null

    rt.lastUsedAt = Date.now()
    let child = this.resolveSubagent(rt, id)
    const rawModel = typeof opts.model === 'string' ? opts.model.trim() : ''
    const explicitModel =
      rawModel && rawModel.toLowerCase() !== 'inherit' ? rawModel : undefined
    const effectiveModel =
      explicitModel ??
      (!child?.model
        ? (rt.appliedModelId ?? this.cachedCatalog?.defaultModelId ?? undefined)
        : undefined)
    if (!child) {
      child = {
        id,
        parentSubagentId: opts.parentSubagentId ?? null,
        messageId: turn.messageId,
        title: opts.title ?? null,
        description: opts.description ?? null,
        role: opts.role ?? null,
        model: effectiveModel,
        cwd: opts.cwd ?? null,
        status: opts.status ?? 'running',
        synthetic: opts.synthetic,
        realSessionId: opts.realSessionId ?? null,
        activeThinkingId: null,
        activeTextId: null,
        emittedSessionMessages: new Set(),
        startedTools: new Map()
      }
      rt.subagents.set(id, child)
    } else if (child.messageId !== turn.messageId) {
      this.closeSubagentActiveThinking(rt, child)
      child.messageId = turn.messageId
      child.activeThinkingId = null
      child.activeTextId = null
      child.startedTools.clear()
      child.emittedSessionMessages.clear()
    }

    const nextOpts =
      effectiveModel !== undefined
        ? { ...opts, model: effectiveModel }
        : { ...opts, model: undefined }
    return this.updateRegisteredSubagent(rt, child, nextOpts, turn.callbacks.onEvent)
  }

  private extractAcpUpdateText(update: Record<string, unknown>): string {
    const content = update.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return extractTextFromMcpContentArray(content) ?? ''
    if (content && typeof content === 'object') {
      const text = (content as { text?: unknown }).text
      if (typeof text === 'string') return text
    }
    return readFirstString(update, ['text', 'message']) ?? ''
  }

  private handleCursorTaskPayload(
    rt: AcpSessionRuntime,
    params: Record<string, unknown>,
    parentChild?: AcpSubagentState | null
  ): void {
    const turn = rt.activeTurn
    if (!turn || turn.declineAllApprovals || turn.knowledgeExtractionOnly) return
    const payloadSessionId = readFirstString(params, ['sessionId'])
    if (
      payloadSessionId &&
      turn.acpSessionId &&
      payloadSessionId !== turn.acpSessionId &&
      !this.resolveSubagent(rt, payloadSessionId)
    ) {
      return
    }
    if (payloadSessionId && rt.abandonedForkIds.has(payloadSessionId)) return

    const childSessionId = readFirstString(params, ['subagentSessionId', 'childSessionId'])
    const id =
      childSessionId ??
      readFirstString(params, ['taskId', 'toolCallId', 'id']) ??
      `cursor-task-${randomUUID()}`
    const title = readFirstString(params, ['description', 'title']) ?? null
    const description = readFirstString(params, ['prompt']) ?? null
    const role = readFirstString(params, ['subagent_type', 'subagentType', 'type']) ?? null
    const model = readFirstString(params, ['model'])
    const status = readFirstString(params, ['status', 'state']) ?? 'running'
    const message = readFirstString(params, ['result', 'output', 'message'])
    const error = readFirstString(params, ['error'])
    const parentSubagentId =
      parentChild?.id ??
      (payloadSessionId && payloadSessionId !== turn.acpSessionId ? payloadSessionId : null)

    this.registerOrUpdateSubagent(rt, turn, {
      id,
      parentSubagentId,
      title,
      description,
      role,
      model,
      status,
      ...(message !== undefined ? { message } : {}),
      ...(error !== undefined ? { error } : {}),
      synthetic: !childSessionId
    })
  }

  private handleNotification(rt: AcpSessionRuntime, notif: JsonRpcNotification): void {
    if (notif.method === 'quota/status_update' && rt.supportsQuota) {
      if (this.runtimes.get(rt.sessionId) === rt && rt.envFingerprint === this.currentEnvFingerprint()) {
        this.onQuotaUpdate?.(this.kind, notif.params)
      }
      return
    }
    if (this.kind === 'cursor' && notif.method === 'cursor/task') {
      this.handleCursorTaskPayload(rt, (notif.params ?? {}) as Record<string, unknown>)
      return
    }
    if (notif.method !== 'session/update') return

    const params = (notif.params ?? {}) as Record<string, unknown>
    const update = (params.update ?? {}) as Record<string, unknown>
    const kind = String(update.sessionUpdate ?? '')
    const notifSessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim()
        ? params.sessionId.trim()
        : null

    // Capture available_commands_update even before activeTurn starts or during session/load,
    // strictly scoped to the parent ACP session (never child subagents or forks).
    if (kind === 'available_commands_update') {
      if (notifSessionId && rt.acpSessionId && notifSessionId !== rt.acpSessionId) return
      if (this.runtimes.get(rt.sessionId) !== rt || rt.envFingerprint !== this.currentEnvFingerprint()) return
      const commands = parseAcpCommands(update.availableCommands, this.kind)
      if (commands.length > 0) {
        rt.availableCommands = commands
        this.cacheCommands(commandScope(rt.cwd, rt.envFingerprint), commands)
        const emitter = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
        emitter({
          type: 'available_commands_updated',
          sessionId: rt.sessionId,
          agentType: this.kind,
          commands
        })
      }
      return
    }

    if (rt.suppressUpdates) return
    if (this.kind !== 'antigravity' && params.sessionId === rt.acpSessionId) {
      if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
        rt.options.configOptions = update.configOptions
      }
      if (kind === 'current_mode_update' && rt.options.modes && typeof update.currentModeId === 'string') {
        rt.options.modes.currentModeId = update.currentModeId
      }
    }

    const turn = rt.activeTurn
    const isParentNotif = Boolean(
      turn && (!notifSessionId || !turn.acpSessionId || notifSessionId === turn.acpSessionId)
    )
    const isPostTurnParentNotif = Boolean(
      !turn &&
        notifSessionId &&
        rt.acpSessionId &&
        notifSessionId === rt.acpSessionId &&
        !rt.abandonedForkIds.has(notifSessionId)
    )
    const updateMeta =
      update._meta && typeof update._meta === 'object' && !Array.isArray(update._meta)
        ? (update._meta as Record<string, unknown>)
        : undefined
    const isToolCallUpdate = kind === 'tool_call' || kind === 'tool_call_update'
    let childTarget: AcpSubagentState | null = null

    if (!isParentNotif && !isPostTurnParentNotif) {
      // Strictly isolate active turn from late notifications emitted by timed-out/abandoned forks:
      // only explicitly registered child subagents (never abandonedForkIds) may route here.
      if (!notifSessionId || rt.abandonedForkIds.has(notifSessionId)) return
      childTarget = this.resolveSubagent(rt, notifSessionId)
      if (!childTarget) return
      if (turn && (turn.declineAllApprovals || turn.knowledgeExtractionOnly)) return
    } else if (
      (isParentNotif && turn && !turn.declineAllApprovals && !turn.knowledgeExtractionOnly) ||
      isPostTurnParentNotif
    ) {
      const parentAcpId = turn?.acpSessionId ?? rt.acpSessionId
      let metaChildId: string | null = null
      if (isToolCallUpdate) {
        const tcId = typeof update.toolCallId === 'string' && update.toolCallId.trim() ? update.toolCallId.trim() : ''
        const tcName = typeof update.name === 'string' && update.name.trim() ? update.name.trim() : undefined
        const tcTitle = typeof update.title === 'string' ? update.title : undefined
        const tcInput = parseNestedArgsObject(update.rawInput)
        const tcClaudeMeta =
          updateMeta?.claudeCode && typeof updateMeta.claudeCode === 'object' && !Array.isArray(updateMeta.claudeCode)
            ? (updateMeta.claudeCode as Record<string, unknown>)
            : undefined
        const tcClaudeToolName = readFirstString(tcClaudeMeta, ['toolName', 'tool_name'])
        const tcMcpIdentity =
          extractAgyMcpToolIdentity(tcName ?? tcTitle, tcInput) ??
          (tcName && tcTitle && tcTitle !== tcName ? extractAgyMcpToolIdentity(tcTitle, tcInput) : null)
        const tcNormalizedName = (tcName ?? tcTitle ?? '').replace(/^Run\s+/i, '').trim()
        const isSpawnToolItself =
          tcClaudeMeta?.subagent === true ||
          /^(?:task|agent)$/i.test(tcClaudeToolName ?? '') ||
          (this.kind === 'claude' &&
            /^(?:task|agent)$/i.test(tcName ?? tcTitle ?? '') &&
            Boolean(readFirstString(tcInput, ['prompt', 'subagent_type', 'subagentType']))) ||
          (!tcMcpIdentity &&
            !isSubagentMcpToolName(tcNormalizedName) &&
            (/^(?:invoke_subagent|run_subagent|browser_subagent|invoke\s+subagent)$/i.test(tcNormalizedName) ||
              updateMeta?.subagent === true ||
              Boolean(updateMeta?.subagent && typeof updateMeta.subagent === 'object' && !Array.isArray(updateMeta.subagent)))) ||
          Boolean(tcId && this.resolveSubagent(rt, tcId))

        if (isSpawnToolItself) {
          // Only route a spawn tool_call as a nested grandchild step when an explicit parent tool reference
          // differs from this toolCallId.
          const explicitParent = this.extractExplicitParentToolRefFromMeta(updateMeta)
          if (explicitParent && explicitParent !== tcId) {
            metaChildId = explicitParent
          }
        } else {
          metaChildId = this.extractChildRefFromMeta(updateMeta)
          if (!metaChildId && this.kind === 'antigravity' && tcId) {
            const compositeMatch = /^(?:child|subagent):([^:]+):/i.exec(tcId)
            if (compositeMatch?.[1]) {
              metaChildId = compositeMatch[1].trim()
            }
          }
        }
      } else {
        metaChildId = this.extractChildRefFromMeta(updateMeta)
      }

      if (metaChildId && metaChildId !== parentAcpId) {
        if (rt.abandonedForkIds.has(metaChildId)) return
        childTarget = this.resolveSubagent(rt, metaChildId)
        if (!childTarget && isParentNotif && turn) {
          childTarget = this.registerOrUpdateSubagent(rt, turn, {
            id: metaChildId,
            status: 'running',
            synthetic: true
          })
        }
      }

      if (
        isPostTurnParentNotif &&
        !childTarget &&
        kind !== 'subagent_update' &&
        kind !== 'session_message' &&
        kind !== 'session_message_chunk' &&
        kind !== 'tool_call_update'
      ) {
        return
      }
    }

    if (childTarget) {
      rt.lastUsedAt = Date.now()
    }

    const emit = turn?.callbacks.onEvent ?? rt.onEvent
    const targetMessageId = childTarget ? childTarget.messageId : turn?.messageId
    if (!targetMessageId && !isPostTurnParentNotif) return

    // Parent-only notifications MUST NOT be applied from child subagent sessions.
    if (kind === 'config_option_update' || kind === 'current_mode_update') {
      return
    }

    if (kind === 'plan') {
      const entries = Array.isArray(update.entries)
        ? (update.entries as Array<Record<string, unknown>>)
        : []
      const planSteps: PlanStep[] = entries
        .filter((e) => typeof e.content === 'string' && e.content.trim())
        .map((e, idx) => {
          const st = String(e.status ?? 'pending')
          const status: PlanStep['status'] =
            st === 'completed'
              ? 'completed'
              : st === 'in_progress' || st === 'inProgress'
                ? 'in_progress'
                : 'pending'
          const pr = String(e.priority ?? '')
          const priority: PlanStep['priority'] =
            pr === 'high' || pr === 'medium' || pr === 'low' ? pr : undefined
          return {
            id: `plan-${idx + 1}`,
            content: String(e.content).trim(),
            status,
            priority
          }
        })
      emit({
        type: 'plan_updated',
        sessionId: rt.sessionId,
        ...(childTarget ? { messageId: childTarget.messageId, subagentId: childTarget.id } : {}),
        planSteps
      })
      return
    }

    if (kind === 'usage_update') {
      // Child usage updates must NEVER overwrite parent context window occupancy / auto-compact.
      if (childTarget || !turn) return
      const usedTokens = Number(update.used ?? 0)
      const contextWindow = Number(update.size ?? 0)
      if (usedTokens > 0) {
        turn.lastUsageUpdateUsed = usedTokens
      }
      if (contextWindow > 0) {
        turn.lastUsageUpdateWindow = contextWindow
        rt.lastContextWindow = contextWindow
      }
      const effectiveWindow = resolveContextWindow3Tier({
        liveContextWindow: contextWindow > 0 ? contextWindow : rt.lastContextWindow,
        modelId: rt.appliedModelId ?? this.cachedCatalog?.defaultModelId,
        catalog: this.cachedCatalog
      })
      if (usedTokens > 0 && effectiveWindow) {
        const usage: SessionUsage = {
          usedTokens,
          contextWindow: effectiveWindow,
          percent: Math.min(100, Math.max(0, Math.round((usedTokens / effectiveWindow) * 100)))
        }
        turn.callbacks.onEvent({
          type: 'usage_updated',
          sessionId: rt.sessionId,
          usage
        })
      }
      return
    }

    if (kind === 'state_update') {
      if (!childTarget) return
      const stateObj =
        update.state && typeof update.state === 'object'
          ? (update.state as { state?: string; stopReason?: string; error?: string; message?: string })
          : null
      const rawState =
        typeof stateObj?.state === 'string'
          ? stateObj.state
          : typeof update.state === 'string'
            ? update.state
            : undefined
      const stopReason =
        typeof stateObj?.stopReason === 'string'
          ? stateObj.stopReason
          : typeof update.stopReason === 'string'
            ? update.stopReason
            : undefined
      const status = rawState === 'idle' ? (stopReason ?? 'idle') : rawState
      const error =
        typeof stateObj?.error === 'string'
          ? stateObj.error
          : typeof update.error === 'string'
            ? update.error
            : status === 'error' || status === 'errored'
              ? readFirstString(stateObj ?? update, ['message', 'reason'])
              : undefined
      if (status) {
        childTarget.status = status
        if (TERMINAL_ACP_SUBAGENT_STATUSES.has(status.toLowerCase())) {
          this.closeSubagentActiveThinking(rt, childTarget)
        }
      }
      if (status || error) {
        emit({
          type: 'subagent_updated',
          sessionId: rt.sessionId,
          messageId: childTarget.messageId,
          agent: {
            id: childTarget.id,
            source: 'native',
            agentType: this.kind,
            ...(status ? { status } : {}),
            ...(error ? { error } : {}),
            updatedAt: new Date().toISOString()
          }
        })
      }
      return
    }

    if (kind === 'agent_thought_chunk') {
      const content = update.content as { text?: string } | string | undefined
      const delta = typeof content === 'string' ? content : (content?.text ?? '')
      if (!delta) return
      if (childTarget) {
        const blockId = childTarget.activeThinkingId ?? `thinking-${childTarget.id}-${randomUUID()}`
        childTarget.activeThinkingId = blockId
        emit({
          type: 'thinking_delta',
          sessionId: rt.sessionId,
          messageId: childTarget.messageId,
          subagentId: childTarget.id,
          blockId,
          delta
        })
      } else if (turn) {
        const blockId = turn.activeThinkingId ?? `thinking-${turn.turnId}`
        turn.activeThinkingId = blockId
        turn.callbacks.onEvent({
          type: 'thinking_delta',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          blockId,
          delta
        })
      }
      return
    }

    if (kind === 'subagent_update') {
      if (turn && (turn.declineAllApprovals || turn.knowledgeExtractionOnly)) return
      const id = typeof update.sessionId === 'string' ? update.sessionId.trim() : ''
      const parentAcpId = turn?.acpSessionId ?? rt.acpSessionId
      if (!id || (parentAcpId && id === parentAcpId) || rt.abandonedForkIds.has(id)) return
      const snapshot = update.state as {
        state?: string
        stopReason?: string
        error?: string
        message?: string
      } | null
      const status = snapshot?.state === 'idle' ? (snapshot.stopReason ?? 'idle') : snapshot?.state
      const error =
        typeof snapshot?.error === 'string'
          ? snapshot.error
          : status === 'error' || status === 'errored'
            ? (typeof snapshot?.message === 'string' ? snapshot.message : undefined)
            : undefined
      const cwd = 'cwd' in update ? (typeof update.cwd === 'string' ? update.cwd : null) : undefined
      const rawUpdateModel =
        readFirstString(update, ['model']) ??
        readFirstString(snapshot as Record<string, unknown> | null, ['model'])
      const patch = {
        ...(childTarget ? { parentSubagentId: childTarget.id } : {}),
        ...('title' in update ? { title: typeof update.title === 'string' ? update.title : null } : {}),
        ...('description' in update ? { description: typeof update.description === 'string' ? update.description : null } : {}),
        ...(rawUpdateModel && rawUpdateModel.toLowerCase() !== 'inherit' ? { model: rawUpdateModel } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...('state' in update ? { status: status || 'unknown' } : {}),
        ...(error !== undefined ? { error } : {})
      }
      if (turn) {
        this.registerOrUpdateSubagent(rt, turn, { id, ...patch })
      } else {
        const existing = this.resolveSubagent(rt, id)
        if (!existing) return
        this.updateRegisteredSubagent(rt, existing, patch, rt.onEvent)
      }
      return
    }

    if (kind === 'cursor_update') {
      if (childTarget || !turn) return
      const caps = update.capabilities as { fork?: object } | undefined
      const anchor = update.anchor as { type?: string; position?: string } | undefined
      if (caps?.fork && anchor?.type === 'agent_message' && anchor.position === 'after' && typeof update.cursorId === 'string') {
        turn.callbacks.onEvent({
          type: 'fork_point',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          nativeMessageId: update.cursorId
        })
      }
      return
    }

    if (kind === 'session_message_chunk' || kind === 'session_message') {
      if (turn && (turn.declineAllApprovals || turn.knowledgeExtractionOnly)) return
      const text = this.extractAcpUpdateText(update)
      if (!text) return
      const targetChild =
        childTarget ??
        (() => {
          const senderId = readFirstString(update, ['senderSessionId', 'fromSessionId'])
          return senderId ? this.resolveSubagent(rt, senderId) : null
        })()
      if (!targetChild) return
      rt.lastUsedAt = Date.now()
      const msgId = readFirstString(update, ['messageId', 'id'])
      if (childTarget) {
        this.closeSubagentActiveThinking(rt, targetChild)
        if (kind === 'session_message_chunk') {
          const blockId = msgId ? `session-msg-${msgId}` : (targetChild.activeTextId ?? `text-${randomUUID()}`)
          targetChild.activeTextId = blockId
          if (msgId) targetChild.emittedSessionMessages.add(msgId)
          emit({
            type: 'text_delta',
            sessionId: rt.sessionId,
            messageId: targetChild.messageId,
            subagentId: targetChild.id,
            blockId,
            delta: text
          })
        } else {
          if (!msgId || !targetChild.emittedSessionMessages.has(msgId)) {
            if (msgId) targetChild.emittedSessionMessages.add(msgId)
            const blockId = msgId ? `session-msg-${msgId}` : `text-${randomUUID()}`
            targetChild.activeTextId = null
            emit({
              type: 'text_delta',
              sessionId: rt.sessionId,
              messageId: targetChild.messageId,
              subagentId: targetChild.id,
              blockId,
              delta: text
            })
          }
          emit({
            type: 'subagent_updated',
            sessionId: rt.sessionId,
            messageId: targetChild.messageId,
            agent: {
              id: targetChild.id,
              source: 'native',
              agentType: this.kind,
              message: text,
              updatedAt: new Date().toISOString()
            }
          })
        }
      } else if (kind === 'session_message_chunk') {
        this.closeSubagentActiveThinking(rt, targetChild)
        const blockId = msgId ? `session-msg-${msgId}` : (targetChild.activeTextId ?? `text-${randomUUID()}`)
        targetChild.activeTextId = blockId
        if (msgId) targetChild.emittedSessionMessages.add(msgId)
        emit({
          type: 'text_delta',
          sessionId: rt.sessionId,
          messageId: targetChild.messageId,
          subagentId: targetChild.id,
          blockId,
          delta: text
        })
      } else {
        targetChild.activeTextId = null
        emit({
          type: 'subagent_updated',
          sessionId: rt.sessionId,
          messageId: targetChild.messageId,
          agent: {
            id: targetChild.id,
            source: 'native',
            agentType: this.kind,
            message: text,
            updatedAt: new Date().toISOString()
          }
        })
      }
      return
    }

    if (kind === 'agent_message_chunk') {
      const content = update.content as { text?: string } | string | undefined
      if (!childTarget && turn && typeof content === 'object' && content && !content.text && turn.callbacks.onImage?.(randomUUID(), content)) {
        this.closeActiveThinking(rt)
        turn.activeTextId = null
        return
      }
      const delta = typeof content === 'string' ? content : (content?.text ?? '')
      if (!delta) return
      if (childTarget) {
        this.closeSubagentActiveThinking(rt, childTarget)
        const blockId = childTarget.activeTextId ?? `text-${randomUUID()}`
        childTarget.activeTextId = blockId
        emit({
          type: 'text_delta',
          sessionId: rt.sessionId,
          messageId: childTarget.messageId,
          subagentId: childTarget.id,
          blockId,
          delta
        })
      } else if (turn) {
        this.closeActiveThinking(rt)
        const blockId = turn.activeTextId ?? `text-${randomUUID()}`
        turn.activeTextId = blockId
        turn.callbacks.onEvent({
          type: 'text_delta',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          blockId,
          delta
        })
      }
      return
    }

    if (kind === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : ''
      if (title) {
        if (childTarget) {
          childTarget.title = title
          emit({
            type: 'subagent_updated',
            sessionId: rt.sessionId,
            messageId: childTarget.messageId,
            agent: {
              id: childTarget.id,
              source: 'native',
              agentType: this.kind,
              title,
              updatedAt: new Date().toISOString()
            }
          })
        } else if (turn) {
          turn.callbacks.onEvent({
            type: 'session_title_updated',
            sessionId: rt.sessionId,
            title
          })
        }
      }
      return
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId ?? randomUUID())
      const rawInput = parseNestedArgsObject(update.rawInput)
      const rawOutput = parseNestedArgsObject(update.rawOutput)
      const rawTitle = typeof update.title === 'string' ? update.title : undefined
      const rawKind = typeof update.kind === 'string' ? update.kind : undefined
      const rawToolName = typeof update.name === 'string' && update.name.trim() ? update.name.trim() : undefined

      // Post-turn ACP v1 subagent tool_call_update completion (e.g. agy 1.5.27 invoke_subagent or Claude Task)
      if (!childTarget && !turn) {
        if (kind !== 'tool_call_update') return
        const existingSub = this.resolveSubagent(rt, toolCallId)
        if (!existingSub) return
        let postOutput =
          readFirstString(rawOutput, ['combinedOutput', 'combined_output', 'stdout', 'output', 'content']) ??
          (Array.isArray(rawOutput?.content) ? extractTextFromMcpContentArray(rawOutput.content) : undefined) ??
          (typeof update.rawOutput === 'string' ? update.rawOutput : undefined)
        const postContentArr = Array.isArray(update.content) ? update.content : []
        for (const item of postContentArr) {
          const block = item as Record<string, unknown>
          if (block.type === 'content' && block.content && typeof block.content === 'object') {
            const innerText = (block.content as { text?: string }).text
            if (innerText) postOutput = postOutput ? `${postOutput}\n${innerText}` : innerText
          } else if (typeof block.text === 'string' && block.text) {
            postOutput = postOutput ? `${postOutput}\n${block.text}` : block.text
          }
        }
        const statusRaw = String(update.status ?? '').toLowerCase()
        const isTerminal =
          statusRaw === 'completed' ||
          statusRaw === 'failed' ||
          statusRaw === 'error' ||
          statusRaw === 'cancelled'
        const failed = statusRaw === 'failed' || statusRaw === 'error' || statusRaw === 'cancelled'
        const subStatus = isTerminal
          ? failed
            ? (statusRaw === 'cancelled' ? 'cancelled' : 'errored')
            : 'completed'
          : (statusRaw || 'running')
        this.updateRegisteredSubagent(
          rt,
          existingSub,
          {
            status: subStatus,
            ...(isTerminal && !failed && postOutput ? { message: postOutput } : {}),
            ...(isTerminal && failed ? { error: postOutput || statusRaw || 'failed' } : {})
          },
          rt.onEvent
        )
        return
      }

      if (childTarget) {
        this.closeSubagentActiveThinking(rt, childTarget)
        childTarget.activeTextId = null
      } else if (turn) {
        this.closeActiveThinking(rt)
        turn.activeTextId = null
      } else {
        return
      }

      const startedTools = childTarget ? childTarget.startedTools : turn!.startedTools
      const subagentEventFields = childTarget ? { subagentId: childTarget.id } : {}
      const effectiveMessageId = targetMessageId!

      const mcpIdentity =
        extractAgyMcpToolIdentity(rawToolName ?? rawTitle, rawInput) ??
        (rawToolName && rawTitle && rawTitle !== rawToolName
          ? extractAgyMcpToolIdentity(rawTitle, rawInput)
          : null)
      const title =
        (mcpIdentity && formatAgyKnowledgeMcpTitle(mcpIdentity)) ||
        (mcpIdentity && isComputerServerName(mcpIdentity.serverName)
          ? formatAgyComputerToolTitleFromIdentity(mcpIdentity, rawInput)
          : null) ||
        friendlyAgyToolTitle(rawTitle ?? rawToolName, rawKind, rawInput)
      const resolvedToolName =
        mcpIdentity?.canonicalName ||
        rawToolName ||
        (rawKind && rawKind !== 'other' ? rawKind : undefined) ||
        rawTitle ||
        rawKind ||
        'tool'
      const resolvedKind =
        rawToolName === 'generate_image'
          ? 'image_generation'
          : mcpIdentity && rawKind === 'execute'
            ? 'mcp'
            : rawKind

      if (!startedTools.has(toolCallId)) {
        const command = mcpIdentity
          ? undefined
          : readFirstString(rawInput, ['CommandLine', 'command_line', 'command'])
        const inputText =
          command ??
          (rawInput && Object.keys(rawInput).length > 0
            ? JSON.stringify(rawInput, null, 2)
            : undefined)
        startedTools.set(toolCallId, { name: resolvedToolName, title, output: '' })
        emit({
          type: 'tool_call_started',
          sessionId: rt.sessionId,
          messageId: effectiveMessageId,
          ...subagentEventFields,
          blockId: toolCallId,
          name: resolvedToolName,
          title,
          kind: resolvedKind,
          input: inputText
        })
      }

      const contentArr = Array.isArray(update.content) ? update.content : []
      const initialOutput =
        readFirstString(rawOutput, [
          'combinedOutput',
          'combined_output',
          'stdout',
          'output',
          'content'
        ]) ??
        (Array.isArray(rawOutput?.content)
          ? extractTextFromMcpContentArray(rawOutput.content)
          : undefined) ??
        (typeof update.rawOutput === 'string' ? update.rawOutput : undefined)
      const contentTexts: string[] = []
      const isComputerImageTool = isAgyComputerImageTool({
        mcpIdentity,
        rawToolName,
        resolvedToolName,
        rawInput
      })

      for (const [index, item] of contentArr.entries()) {
        const block = item as Record<string, unknown>
        if (block.type === 'diff') {
          const filePath = readFirstString(block, ['path', 'filePath', 'TargetFile'])
          if (filePath) {
            let diff = typeof block.diff === 'string' ? block.diff : undefined
            let additions = 0
            let deletions = 0
            if (diff) {
              const counts = countDiffLines(diff)
              additions = counts.additions
              deletions = counts.deletions
            } else {
              const built = textDelta(
                typeof block.oldText === 'string' ? block.oldText : '',
                typeof block.newText === 'string' ? block.newText : ''
              )
              diff = built.diff
              additions = built.additions
              deletions = built.deletions
            }
            const change: FileChangeRecord = {
              path: filePath,
              kind: block.newText === null ? 'deleted' : typeof block.oldText === 'string' || block.diff ? 'modified' : 'added',
              diff,
              additions,
              deletions,
              source: 'agent',
              updatedAt: new Date().toISOString()
            }
            emit({
              type: 'file_changed',
              sessionId: rt.sessionId,
              messageId: effectiveMessageId,
              ...subagentEventFields,
              blockId: `${toolCallId}:${filePath}`,
              change
            })
          }
        } else if (block.type === 'content' && block.content && typeof block.content === 'object') {
          const inner = block.content as { text?: string }
          if (inner.text) {
            contentTexts.push(inner.text)
          } else if (!childTarget && turn && update.status !== 'failed' && update.status !== 'cancelled') {
            // ACP updates can repeat the tool's content array when its status changes.
            // Skip computer screenshot image blocks here as defense-in-depth (they are archived via
            // archiveComputerSessionScreenshot on tool_call_completed, avoiding duplicate generated_image blocks).
            const tool = startedTools.get(toolCallId)!
            const id = `${turn.turnId}:${toolCallId}:image:${index}`
            if (!isComputerImageTool && !tool.imageIds?.has(id) && turn.callbacks.onImage?.(id, inner)) {
              (tool.imageIds ??= new Set()).add(id)
            }
          }
        } else if (typeof block.text === 'string' && block.text) {
          contentTexts.push(block.text)
        }
      }

      const extractedOutput = mergeAgyToolOutputText(initialOutput, contentTexts)

      const statusRaw = String(update.status ?? '').toLowerCase()
      const isTerminal =
        statusRaw === 'completed' ||
        statusRaw === 'failed' ||
        statusRaw === 'error' ||
        statusRaw === 'cancelled'
      const failed = statusRaw === 'failed' || statusRaw === 'error' || statusRaw === 'cancelled'

      // Secondary claude-agent-acp & ACP v1 (agy 1.5.27) compatibility:
      // initialize/update native subagent from Task/Agent, invoke_subagent, or explicit child session metadata
      if (turn && !turn.declineAllApprovals && !turn.knowledgeExtractionOnly) {
        const claudeMeta =
          updateMeta?.claudeCode && typeof updateMeta.claudeCode === 'object' && !Array.isArray(updateMeta.claudeCode)
            ? (updateMeta.claudeCode as Record<string, unknown>)
            : undefined
        const subagentMeta =
          updateMeta?.subagent && typeof updateMeta.subagent === 'object' && !Array.isArray(updateMeta.subagent)
            ? (updateMeta.subagent as Record<string, unknown>)
            : undefined
        const claudeToolName = readFirstString(claudeMeta, ['toolName', 'tool_name'])
        const isClaudeSubagentSpawn =
          claudeMeta?.subagent === true ||
          /^(?:task|agent)$/i.test(claudeToolName ?? '') ||
          (this.kind === 'claude' &&
            /^(?:task|agent)$/i.test(rawToolName ?? rawTitle ?? '') &&
            Boolean(readFirstString(rawInput, ['prompt', 'subagent_type', 'subagentType'])))
        const normalizedNameOrTitle = (rawToolName ?? rawTitle ?? '').replace(/^Run\s+/i, '').trim()
        const isAgySubagentSpawn =
          !mcpIdentity &&
          !isSubagentMcpToolName(normalizedNameOrTitle) &&
          (/^(?:invoke_subagent|run_subagent|browser_subagent|invoke\s+subagent)$/i.test(normalizedNameOrTitle) ||
            updateMeta?.subagent === true ||
            Boolean(subagentMeta))
        const rawChildSessionRef =
          !mcpIdentity && !isSubagentMcpToolName(normalizedNameOrTitle)
            ? this.extractReferencedChildSessionId(
                updateMeta,
                rawInput,
                rawOutput,
                isAgySubagentSpawn || isClaudeSubagentSpawn
              )
            : null
        const parentAcpId = turn.acpSessionId ?? rt.acpSessionId
        const isAbandonedChildRef = Boolean(rawChildSessionRef && rt.abandonedForkIds.has(rawChildSessionRef))
        const validChildSessionRef =
          rawChildSessionRef &&
          !isAbandonedChildRef &&
          rawChildSessionRef !== parentAcpId
            ? rawChildSessionRef
            : null
        const existingByTool = this.resolveSubagent(rt, toolCallId)
        const existingByRef = validChildSessionRef ? this.resolveSubagent(rt, validChildSessionRef) : null
        const isNonChildOutputRef = Boolean(!childTarget && validChildSessionRef && !isAbandonedChildRef)

        if (
          !isAbandonedChildRef &&
          (isClaudeSubagentSpawn || isAgySubagentSpawn || existingByTool || isNonChildOutputRef)
        ) {
          const canonicalId = existingByTool?.id ?? existingByRef?.id ?? validChildSessionRef ?? toolCallId
          const subStatus = isTerminal
            ? failed
              ? (statusRaw === 'cancelled' ? 'cancelled' : 'errored')
              : 'completed'
            : (statusRaw || 'running')
          const spawnTitle =
            readFirstString(rawInput, [
              'description',
              'title',
              'name',
              'Name',
              'TaskName',
              'task_name',
              'taskName',
              'intention'
            ]) ??
            readFirstString(subagentMeta, ['title', 'name']) ??
            rawTitle ??
            title
          const spawnPrompt =
            readFirstString(rawInput, ['prompt', 'Prompt', 'Task', 'task', 'instructions', 'intention']) ??
            readFirstString(subagentMeta, ['description', 'prompt'])
          const spawnRole =
            readFirstString(rawInput, [
              'subagent_type',
              'subagentType',
              'type_name',
              'typeName',
              'SubagentType',
              'role',
              'agent_type',
              'agentType'
            ]) ?? readFirstString(subagentMeta, ['role', 'type', 'typeName'])
          const spawnModel =
            readFirstString(rawInput, ['model', 'Model']) ?? readFirstString(subagentMeta, ['model'])
          const spawnCwd =
            readFirstString(rawInput, ['cwd', 'working_directory', 'workingDirectory']) ??
            readFirstString(subagentMeta, ['cwd'])
          const isSynthetic = existingByTool
            ? existingByTool.synthetic
            : validChildSessionRef
              ? canonicalId !== validChildSessionRef
              : true
          const registered = this.registerOrUpdateSubagent(rt, turn, {
            id: canonicalId,
            ...(childTarget && childTarget.id !== canonicalId ? { parentSubagentId: childTarget.id } : {}),
            ...(spawnTitle ? { title: spawnTitle } : {}),
            ...(spawnPrompt ? { description: spawnPrompt } : {}),
            ...(spawnRole ? { role: spawnRole } : {}),
            ...(spawnModel ? { model: spawnModel } : {}),
            ...(spawnCwd ? { cwd: spawnCwd } : {}),
            status: subStatus,
            ...(isTerminal && !failed && extractedOutput ? { message: extractedOutput } : {}),
            ...(isTerminal && failed ? { error: extractedOutput || statusRaw || 'failed' } : {}),
            synthetic: isSynthetic,
            ...(validChildSessionRef ? { realSessionId: validChildSessionRef } : {})
          })
          if (registered) {
            if (toolCallId && toolCallId !== registered.id) {
              this.registerSubagentAlias(rt, toolCallId, registered.id)
            }
            if (validChildSessionRef && validChildSessionRef !== registered.id) {
              this.registerSubagentAlias(rt, validChildSessionRef, registered.id)
            }
          }
        }
      }

      if (isTerminal) {
        const trackedOutput = startedTools.get(toolCallId)?.output || undefined
        emit({
          type: 'tool_call_completed',
          sessionId: rt.sessionId,
          messageId: effectiveMessageId,
          ...subagentEventFields,
          blockId: toolCallId,
          status: failed ? 'failed' : 'completed',
          output: extractedOutput || trackedOutput,
          exitCode: readFirstNumber(rawOutput, ['exitCode', 'exit_code'])
        })
      } else if (extractedOutput) {
        const tracked = startedTools.get(toolCallId)
        if (tracked && extractedOutput !== tracked.output) {
          const delta = extractedOutput.startsWith(tracked.output)
            ? extractedOutput.slice(tracked.output.length)
            : extractedOutput
          tracked.output = extractedOutput
          if (delta) {
            emit({
              type: 'tool_call_delta',
              sessionId: rt.sessionId,
              messageId: effectiveMessageId,
              ...subagentEventFields,
              blockId: toolCallId,
              delta
            })
          }
        }
      }
    }
  }

  private askQuestion(
    rt: AcpSessionRuntime,
    title: string,
    question: string,
    options: AskQuestionOption[],
    childTarget?: AcpSubagentState | null
  ): Promise<AcpQuestionResponse> {
    if (childTarget?.status.toLowerCase() === 'cancelled') {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const messageId = childTarget ? childTarget.messageId : rt.activeTurn?.messageId
    if (!messageId) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    const questionId = randomUUID()
    if (childTarget) {
      this.closeSubagentActiveThinking(rt, childTarget)
    } else {
      this.closeActiveThinking(rt)
    }
    const subagentFields = childTarget
      ? {
          subagentId: childTarget.id,
          ...(childTarget.title ? { subagentTitle: childTarget.title } : {})
        }
      : {}
    return new Promise(resolve => {
      rt.pendingQuestions.set(questionId, {
        questionId,
        subagentId: childTarget?.id,
        options,
        resolve
      })
      emit({
        type: 'ask_question_requested',
        sessionId: rt.sessionId,
        messageId,
        ...subagentFields,
        question: {
          type: 'ask_question',
          id: `ask-${questionId}`,
          questionId,
          ...subagentFields,
          title,
          question,
          options,
          allowFreeText: false,
          status: 'pending'
        }
      })
    })
  }

  private async handleCursorQuestions(
    rt: AcpSessionRuntime,
    params: Record<string, unknown>,
    childTarget?: AcpSubagentState | null
  ) {
    const questions = params.questions as Array<{
      id: string
      prompt: string
      allowMultiple?: boolean
      options: { id: string; label: string }[]
    }>
    const title = readFirstString(params, ['title']) || agentName('cursor')
    const answers = []
    for (const question of questions) {
      const selectedOptionIds: string[] = []
      let remaining = question.options.map(({ id, label }) => ({ optionId: id, label }))
      // TBoat's question card returns one selection at a time.
      const done = { optionId: randomUUID(), label: getMainLocale().startsWith('zh') ? '完成选择' : 'Done' }
      while (remaining.length) {
        const options = selectedOptionIds.length ? [...remaining, done] : remaining
        const { outcome } = await this.askQuestion(rt, title, question.prompt, options, childTarget)
        if (outcome.outcome === 'cancelled') return { outcome }
        if (outcome.optionId === done.optionId) break
        selectedOptionIds.push(outcome.optionId)
        if (!question.allowMultiple) break
        remaining = remaining.filter(item => item.optionId !== outcome.optionId)
      }
      answers.push({ questionId: question.id, selectedOptionIds })
    }
    return { outcome: { outcome: 'answered', answers } }
  }

  private async handleServerRequest(
    rt: AcpSessionRuntime,
    req: JsonRpcServerRequest
  ): Promise<unknown> {
    const p = (req.params ?? {}) as Record<string, unknown>
    const reqSessionId =
      typeof p.sessionId === 'string' && p.sessionId.trim() ? p.sessionId.trim() : null
    const rawToolCall =
      p.toolCall && typeof p.toolCall === 'object' && !Array.isArray(p.toolCall)
        ? (p.toolCall as Record<string, unknown>)
        : undefined
    const reqMeta =
      p._meta && typeof p._meta === 'object' && !Array.isArray(p._meta)
        ? (p._meta as Record<string, unknown>)
        : undefined
    const toolCallMeta =
      rawToolCall?._meta && typeof rawToolCall._meta === 'object' && !Array.isArray(rawToolCall._meta)
        ? (rawToolCall._meta as Record<string, unknown>)
        : undefined
    const metaChildId =
      this.extractChildRefFromMeta(toolCallMeta) ?? this.extractChildRefFromMeta(reqMeta)

    // 1. Hard guard FIRST: zero-spawn forked triage turns & native compaction auto-cancel ALL requests
    //    (including any child subagent requests) immediately without emitting UI events.
    if (rt.activeTurn?.declineAllApprovals) {
      return { outcome: { outcome: 'cancelled' } }
    }

    // 2. Pre-compact warm knowledge extraction guard (Option A) MUST run BEFORE child routing:
    //    ONLY allow safe non-destructive `tboat-memory` / `tboat-skill` calls on the parent session.
    //    Silently cancel child sessions, `tboat-subagent`, `tboat-board`, `tboat-workbench`,
    //    `tboat-browser`, destructive actions, and interactive questions.
    if (rt.activeTurn?.knowledgeExtractionOnly) {
      const matchesParent =
        !reqSessionId ||
        !rt.activeTurn.acpSessionId ||
        reqSessionId === rt.activeTurn.acpSessionId
      if (!matchesParent || metaChildId || req.method !== 'session/request_permission') {
        return { outcome: { outcome: 'cancelled' } }
      }
      const toolCall = (p.toolCall ?? {}) as Record<string, unknown>
      const rawOptions = Array.isArray(p.options)
        ? (p.options as Array<{ optionId?: string; name?: string; description?: string; kind?: string }>)
        : []
      if (
        rt.hasKnowledgeMcp &&
        isSafeAutoApproveTboatKnowledgeToolCall(toolCall, { preCompactOnly: true })
      ) {
        const allow =
          rawOptions.find((o) => o.kind === 'allow_once') ??
          rawOptions.find((o) => o.kind === 'allow_always')
        return {
          outcome: {
            outcome: 'selected',
            optionId: allow?.optionId ? String(allow.optionId) : 'allow_once'
          }
        }
      }
      return { outcome: { outcome: 'cancelled' } }
    }

    // 3. Resolve parent vs explicitly registered child subagent; hard-deny abandoned forks & unknown sessions.
    const isParentSession = Boolean(
      rt.activeTurn && (!reqSessionId || !rt.activeTurn.acpSessionId || reqSessionId === rt.activeTurn.acpSessionId)
    )
    const isPostTurnParentSession = Boolean(
      !rt.activeTurn &&
        reqSessionId &&
        rt.acpSessionId &&
        reqSessionId === rt.acpSessionId &&
        !rt.abandonedForkIds.has(reqSessionId)
    )
    let childTarget: AcpSubagentState | null = null
    if (!isParentSession && !isPostTurnParentSession) {
      if (reqSessionId && !rt.abandonedForkIds.has(reqSessionId)) {
        childTarget = this.resolveSubagent(rt, reqSessionId)
      }
    } else if (metaChildId) {
      const parentAcpId = rt.activeTurn?.acpSessionId ?? rt.acpSessionId
      if (metaChildId !== parentAcpId) {
        if (rt.abandonedForkIds.has(metaChildId)) {
          return { outcome: { outcome: 'cancelled' } }
        }
        childTarget = this.resolveSubagent(rt, metaChildId)
        if (
          !childTarget &&
          isParentSession &&
          rt.activeTurn &&
          !rt.activeTurn.declineAllApprovals &&
          !rt.activeTurn.knowledgeExtractionOnly
        ) {
          childTarget = this.registerOrUpdateSubagent(rt, rt.activeTurn, {
            id: metaChildId,
            status: 'running',
            synthetic: true
          })
        }
      }
    }
    if (!isParentSession && !childTarget) {
      return { outcome: { outcome: 'cancelled' } }
    }
    if (childTarget) {
      rt.lastUsedAt = Date.now()
      if (childTarget.status.toLowerCase() === 'cancelled') {
        return { outcome: { outcome: 'cancelled' } }
      }
    }

    if (this.kind === 'cursor') {
      switch (req.method) {
        case 'cursor/ask_question':
          return this.handleCursorQuestions(rt, p, childTarget)
        case 'cursor/create_plan': {
          const plan = readFirstString(p, ['plan', 'overview'])
          const messageId = childTarget ? childTarget.messageId : rt.activeTurn?.messageId
          if (!plan || !messageId) return { outcome: { outcome: 'cancelled' } }
          if (childTarget) {
            this.closeSubagentActiveThinking(rt, childTarget)
            childTarget.activeTextId = null
          } else if (rt.activeTurn) {
            this.closeActiveThinking(rt)
            rt.activeTurn.activeTextId = null
          }
          const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
          emit({
            type: 'text_delta',
            sessionId: rt.sessionId,
            messageId,
            ...(childTarget ? { subagentId: childTarget.id } : {}),
            blockId: `text-${randomUUID()}`,
            delta: plan
          })
          // Acknowledge delivery so Cursor can save the plan. Execution is a separate turn.
          return { outcome: { outcome: 'accepted' } }
        }
        case 'cursor/task':
          this.handleCursorTaskPayload(rt, p, childTarget)
          return {}
        case 'cursor/update_todos':
        case 'cursor/generate_image':
          return {}
      }
    }

    if (req.method !== 'session/request_permission') {
      return { outcome: { outcome: 'cancelled' } }
    }

    const toolCall = (p.toolCall ?? {}) as Record<string, unknown>
    const toolCallId = String(toolCall.toolCallId ?? '')
    const rawOptions = Array.isArray(p.options)
      ? (p.options as Array<{ optionId?: string; name?: string; description?: string; kind?: string }>)
      : []

    // Interactive user question (interaction_*): NEVER auto-approve even in full_auto!
    if (toolCallId.startsWith('interaction_')) {
      const qOptions: AskQuestionOption[] = rawOptions.map((o, idx) => ({
        optionId: String(o.optionId ?? `opt-${idx + 1}`),
        label: o.name?.trim() || tMain('adapter.optionLabel', { index: idx + 1 }),
        description: o.description?.trim()
      }))
      const title =
        typeof toolCall.title === 'string' && toolCall.title.trim()
          ? toolCall.title.trim()
          : this.kind === 'antigravity' ? tMain('adapter.agy.confirmTitle') : agentName(this.kind)
      const rawInput =
        toolCall.rawInput && typeof toolCall.rawInput === 'object'
          ? (toolCall.rawInput as Record<string, unknown>)
          : undefined
      const questionText =
        readFirstString(rawInput, ['question', 'Question', 'prompt', 'message']) || title

      return this.askQuestion(rt, title, questionText, qOptions, childTarget)
    }

    const options: ApprovalOption[] =
      rawOptions.length > 0
        ? rawOptions.map((o, idx) => {
            const k = String(o.kind ?? '')
            const kind: ApprovalOption['kind'] =
              k === 'allow_always' || k === 'allow_once' || k === 'reject_once' || k === 'reject_always'
                ? k
                : idx === 0
                  ? 'allow_once'
                  : 'reject_once'
            const label =
              kind === 'allow_once'
                ? tMain('adapter.approval.allowOnce')
                : kind === 'allow_always'
                  ? tMain('adapter.approval.allowAlways')
                  : kind === 'reject_always'
                    ? tMain('adapter.approval.rejectAlways')
                    : tMain('adapter.approval.deny')
            return {
              optionId: String(o.optionId ?? kind),
              label,
              kind
            }
          })
        : [
            { optionId: 'allow_once', label: tMain('adapter.approval.allowOnce'), kind: 'allow_once' },
            {
              optionId: 'allow_always',
              label: tMain('adapter.approval.allowAlways'),
              kind: 'allow_always'
            },
            { optionId: 'reject_once', label: tMain('adapter.approval.deny'), kind: 'reject_once' }
          ]

    // Destructive Option A knowledge calls (action='remove'|'delete') MUST ALWAYS ask the user,
    // even in full_auto mode!
    const isDestructiveKnowledge = isDestructiveTboatKnowledgeToolCall(toolCall)
    const isComputerCall = isComputerMcpToolCall(toolCall)

    if (rt.permissionMode === 'plan' && isMutatingComputerMcpToolCall(toolCall)) {
      return { outcome: { outcome: 'cancelled' } }
    }

    // In full_auto, or for harmless internal tboat-workbench / tboat-subagent / read-only tboat-computer /
    // non-destructive Option A knowledge MCP calls, silently auto-approve without interrupting the user
    // (prefer allow_once to avoid widening scope).
    if (
      !isDestructiveKnowledge &&
      ((rt.permissionMode === 'full_auto' && !isComputerCall) ||
        isSafeAutoApproveWorkbenchMcpToolCall(toolCall) ||
        isSafeAutoApproveSubagentMcpToolCall(toolCall, {
          permissionMode: rt.permissionMode,
          hasSubagentMcp: rt.hasSubagentMcp
        }) ||
        isSafeAutoApproveComputerMcpToolCall(toolCall, {
          permissionMode: rt.permissionMode,
          hasComputerMcp: rt.hasComputerMcp
        }) ||
        (rt.hasKnowledgeMcp &&
          isSafeAutoApproveTboatKnowledgeToolCall(toolCall, { preCompactOnly: false })))
    ) {
      const allow =
        options.find((o) => o.kind === 'allow_once') ??
        options.find((o) => o.kind === 'allow_always')
      if (allow) {
        return { outcome: { outcome: 'selected', optionId: allow.optionId } }
      }
    }

    const approvalId = randomUUID()
    const rawInput = parseNestedArgsObject(toolCall.rawInput)
    const command = readFirstString(rawInput, ['CommandLine', 'command_line', 'command'])
    const filePath = readFirstString(rawInput, ['TargetFile', 'Path', 'AbsolutePath', 'file_path'])
    const computerTargetSummary = isComputerCall
      ? (() => {
          const nestedArgs = parseNestedArgsObject(
            rawInput?.Arguments ?? rawInput?.arguments ?? rawInput?.args
          )
          const args = nestedArgs ?? rawInput
          if (!args) return undefined
          const parts: string[] = []
          const app = readFirstString(args, ['app'])
          if (app) parts.push(app)
          if (typeof args.elementIndex === 'number') parts.push(`#${args.elementIndex}`)
          else if (typeof args.x === 'number' && typeof args.y === 'number') {
            parts.push(`(${args.x}, ${args.y})`)
          }
          const key = readFirstString(args, ['key', 'action', 'direction'])
          if (key) parts.push(key)
          return parts.length > 0 ? parts.join(' · ') : undefined
        })()
      : undefined
    const title = friendlyAgyToolTitle(
      typeof toolCall.name === 'string' &&
        extractAgyMcpToolIdentity(toolCall.name, rawInput)
        ? toolCall.name
        : typeof toolCall.title === 'string' && toolCall.title.trim()
          ? toolCall.title
          : typeof toolCall.name === 'string' && toolCall.name.trim()
            ? toolCall.name
            : this.kind === 'antigravity'
              ? tMain('adapter.agy.approvalTitle')
              : agentName(this.kind),
      typeof toolCall.kind === 'string' ? toolCall.kind : undefined,
      rawInput
    )
    const summary = command || filePath || computerTargetSummary || tMain('adapter.approval.defaultSummary')

    const messageId = childTarget ? childTarget.messageId : rt.activeTurn?.messageId
    const emit = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    const subagentFields = childTarget
      ? {
          subagentId: childTarget.id,
          ...(childTarget.title ? { subagentTitle: childTarget.title } : {})
        }
      : {}

    return new Promise<unknown>((resolve) => {
      rt.pendingApprovals.set(approvalId, {
        approvalId,
        subagentId: childTarget?.id,
        options,
        resolve
      })
      if (messageId) {
        if (childTarget) {
          this.closeSubagentActiveThinking(rt, childTarget)
        } else {
          this.closeActiveThinking(rt)
        }
        emit({
          type: 'approval_requested',
          sessionId: rt.sessionId,
          messageId,
          ...subagentFields,
          approval: {
            type: 'approval',
            id: `approval-${approvalId}`,
            approvalId,
            ...subagentFields,
            title,
            summary,
            command,
            filePath,
            options,
            status: 'pending'
          }
        })
      }
    })
  }
}

export { AcpAgentAdapter as AgyAcpAdapter }
