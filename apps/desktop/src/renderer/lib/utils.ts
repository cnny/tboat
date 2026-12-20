import {
  deriveRequirementStatus,
  extractGroupMentions,
  REQUIREMENT_BOT_HANDLE,
  REQUIREMENT_BOT_ID,
  type BotActionItem,
  type BotActionPayload,
  type BotActionStatus,
  type BotActionType,
  type DerivedRequirementStatus,
  type KnowledgeCatalog,
  type Message,
  type MessageKind,
  type MessageMentionTarget,
  type PrdLink,
  type PromoteSessionToRequirementRequest,
  type PromoteSessionToRequirementResponse,
  type Requirement,
  type RequirementBoardStatus,
  type RequirementGroupBotProfile,
  type RequirementGroupContextResponse,
  type RequirementNotification,
  type RequirementNotificationKind,
  type RequirementPriority,
  type RequirementStage,
  type RequirementStageContextResponse,
  type RequirementStageInput,
  type RequirementStageStatus,
  type RequirementSyncResponse,
  type RequirementTemplate,
  type RequirementTemplateListResponse,
  type RequirementTemplateStageDef,
  type RequirementTransitionPayload,
  type ResolveGroupCardActionRequest,
  type ResolveGroupCardActionResponse,
  type Sprint,
  type SprintStatus,
  type StageHandoff,
  type StageHandoffGitRef,
  type StartRequirementStageResponse,
  type SubmitStageHandoffRequest,
  type SubmitStageHandoffResponse,
  type WorkflowCardKind,
  type WorkflowCardPayload,
  type WorkflowCardStatus,
  type WsNotificationEvent
} from '@tboat/protocol'
import {
  COMPUTER_TOOL_BY_ACTION,
  COMPUTER_TOOL_BY_NAME,
  COMPUTER_TOOL_DEFINITIONS,
  isComputerServerName,
  parsePrefixedComputerMcpTool,
  resolveCanonicalComputerToolName,
  type ComputerToolAction,
  type ComputerToolName
} from '../../shared/computer-tools'
import type {
  AgentKind,
  LocalMessageBlock,
  LocalSessionSummary,
  PermissionMode,
  ReasoningEffort,
  TboatRequestInput,
  TboatRole
} from '../../shared/types'
export {
  deriveRequirementStatus,
  extractGroupMentions,
  REQUIREMENT_BOT_HANDLE,
  REQUIREMENT_BOT_ID,
  type BotActionItem,
  type BotActionPayload,
  type BotActionStatus,
  type BotActionType,
  type DerivedRequirementStatus,
  type Message,
  type MessageKind,
  type MessageMentionTarget,
  type PrdLink,
  type PromoteSessionToRequirementRequest,
  type PromoteSessionToRequirementResponse,
  type Requirement,
  type RequirementBoardStatus,
  type RequirementGroupBotProfile,
  type RequirementGroupContextResponse,
  type RequirementNotification,
  type RequirementNotificationKind,
  type RequirementPriority,
  type RequirementStage,
  type RequirementStageContextResponse,
  type RequirementStageInput,
  type RequirementStageStatus,
  type RequirementSyncResponse,
  type RequirementTemplate,
  type RequirementTemplateListResponse,
  type RequirementTemplateStageDef,
  type RequirementTransitionPayload,
  type ResolveGroupCardActionRequest,
  type ResolveGroupCardActionResponse,
  type Sprint,
  type SprintStatus,
  type StageHandoff,
  type StageHandoffGitRef,
  type StartRequirementStageResponse,
  type SubmitStageHandoffRequest,
  type SubmitStageHandoffResponse,
  type WorkflowCardKind,
  type WorkflowCardPayload,
  type WorkflowCardStatus,
  type WsNotificationEvent
}
export {
  extractConclusionMarkdown,
  splitTurnProcessAndConclusion,
  type TurnBlockPartition
} from '../../shared/turn-blocks'
import { getIntlLocale, t } from '../i18n'

export class EnterpriseApiError extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'EnterpriseApiError'
    this.status = status
    this.code = code
  }
}

export async function enterpriseApi<T = unknown>(
  method: TboatRequestInput['method'],
  path: string,
  body?: unknown
): Promise<T> {
  if (!window.tboat?.enterprise) {
    throw new EnterpriseApiError(503, t('api.bridgeNotReady'))
  }
  const res = await window.tboat.enterprise.request<T>({ method, path, body })
  if (!res.ok) {
    const obj = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>) : null
    const code = typeof obj?.error === 'string' ? obj.error : undefined
    const msg =
      res.error ||
      (typeof obj?.message === 'string' ? obj.message : undefined) ||
      t('api.requestFailed', { status: res.status })
    throw new EnterpriseApiError(res.status, msg, code)
  }
  return res.data as T
}

export async function listRequirementTemplates(teamId: string): Promise<RequirementTemplate[]> {
  const res = await enterpriseApi<RequirementTemplateListResponse>(
    'GET',
    `/api/v1/teams/${encodeURIComponent(teamId)}/requirement-templates`
  )
  return res.templates ?? []
}

export type ActiveView = 'chat' | 'board' | 'knowledge' | 'schedules'
export type WorkbenchDestination = ActiveView | 'skills' | 'memories'
export type { InspectorTab } from '../../shared/types'
export type ThemeMode = 'light' | 'dark'

export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent'

export interface ServerTeamMember {
  id: string
  teamId: string
  userId: string
  role: TboatRole
  email: string
  displayName: string
  createdAt: string
}

export function knowledgeDomains(catalog?: KnowledgeCatalog | null, labels: string[] = []) {
  const names = new Set<string>()
  const aliases = new Map<string, string>()
  for (const { name, aliases: variants } of catalog?.domains ?? []) {
    names.add(name)
    for (const label of [name, ...variants]) aliases.set(label.toLowerCase(), name)
  }
  const resolve = (label: string) => aliases.get(label.trim().toLowerCase()) ?? label.trim()
  for (const label of [...(catalog?.discovered?.domains ?? []), ...labels]) names.add(resolve(label))
  return { names: [...names], resolve }
}

export type ServerSkillGateReport = import('@tboat/protocol').DeterministicGateReport
export type ServerSkill = import('@tboat/protocol').Skill
export type ServerSkillVersion = import('@tboat/protocol').SkillVersion

export interface ServerSkillDraft extends ServerSkillVersion {
  skillSlug: string
  skillScope: 'team' | 'private'
  skillStatus: 'active' | 'deprecated' | 'archived'
  currentPublishedVersion?: number | null
  currentPublishedContent?: string | null
}

export function mySkillDrafts(drafts: ServerSkillDraft[], userId?: string | null): ServerSkillDraft[] {
  return drafts.filter(draft =>
    draft.skillScope === 'private' || (!!userId && draft.createdByUserId === userId)
  )
}

export interface ServerMemory {
  id: string
  audienceSessionId?: string | null
  teamId?: string
  ownerUserId?: string | null
  scope: 'private' | 'project' | 'department' | 'company'
  projectId?: string | null
  departmentId?: string | null
  category?:
    | 'architecture'
    | 'pitfall'
    | 'domain_rule'
    | 'convention'
    | 'environment'
    | 'decision'
    | 'general'
  status?: 'active' | 'stale' | 'superseded' | 'archived'
  title: string
  content: string
  tags: string[]
  confidence?: number
  corroborationCount?: number
  relatedPaths?: string[]
  supersededById?: string | null
  version?: number
  autoExtracted?: boolean
  sourceType?:
    | 'mcp_hot'
    | 'native_watcher'
    | 'compact_hook'
    | 'task_done'
    | 'requirement_handoff'
    | 'manual'
    | 'auto_promoted'
  promotedFromIds?: string[]
  lastVerifiedAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface ServerMemoryHit {
  memory: ServerMemory
  score: number
  vectorScore?: number
  lexicalScore?: number
  scopeWeight?: number
  snippet: string
  matchedTerms?: string[]
}

export interface ServerSessionMember {
  userId: string
  displayName: string
  email: string
  role: TboatRole
  locked?: boolean
  lockReason?: 'creator' | 'owner' | 'stage_assignee' | null
}

export interface ServerSession {
  id: string
  teamId: string
  taskId?: string | null
  requirementId?: string | null
  requirementStageId?: string | null
  projectId?: string | null
  departmentId?: string | null
  title: string
  mode: 'direct' | 'group'
  sessionKind?: 'standard' | 'requirement_group'
  pinned?: boolean
  triggerMode: 'auto' | 'mention_only'
  executionMode?: 'distributed_local' | 'node_dispatch'
  latestMessageSeq?: number
  createdByUserId: string
  activeNodeId?: string | null
  activeNodeName?: string | null
  activeAgentKind: AgentKind
  modelId?: string | null
  reasoningEffort?: ReasoningEffort | null
  workspacePath?: string | null
  privateKnowledgeAllowed: boolean
  memberCount?: number
  members?: ServerSessionMember[]
  createdAt: string
  updatedAt: string
}

export interface ServerMessage {
  id: string
  sessionId: string
  seq?: number
  runId?: string | null
  authorType: 'human' | 'agent' | 'system'
  authorUserId?: string | null
  authorDisplayName?: string | null
  authorRole?: TboatRole | null
  agentKind?: AgentKind | null
  invokedByUserId?: string | null
  invokedByDisplayName?: string | null
  sourceNodeId?: string | null
  compactSummary?: string | null
  content: string
  mentions?: string[]
  messageKind?: MessageKind
  mentionedUserIds?: string[]
  mentionTargets?: MessageMentionTarget[]
  transitionPayload?: RequirementTransitionPayload | null
  cardPayload?: WorkflowCardPayload | null
  botAction?: BotActionPayload | null
  metadata?: Message['metadata']
  createdAt: string
  updatedAt?: string
}

export interface ServerRun {
  id: string
  agentKind: AgentKind
  status: 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled'
  finalText?: string | null
  errorMessage?: string | null
  startedAt?: string | null
  createdAt: string
}

export interface ServerApproval {
  approvalId: string
  runId: string
  nodeId: string
  hostOwnerUserId: string
  actionType: string
  summary: string
  command?: string | null
  filePath?: string | null
  riskLevel: 'low' | 'medium' | 'high'
  status: 'pending' | 'approved' | 'denied' | 'expired'
}

export const ROLE_RANK: Record<TboatRole, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4
}

export function hasMinRole(role: TboatRole | null | undefined, min: TboatRole): boolean {
  if (!role) return false
  return ROLE_RANK[role] >= ROLE_RANK[min]
}

export function getRoleLabel(role: TboatRole): string {
  return t(`role.${role}`)
}

export function getBoardStatusLabel(status: RequirementBoardStatus): string {
  return t(`req.boardStatus.${status}`)
}

export function getDerivedStatusLabel(status: DerivedRequirementStatus): string {
  return t(`req.boardStatus.${status}`)
}

export function getStageStatusLabel(status: RequirementStageStatus): string {
  return t(`req.stageStatus.${status}`)
}

export const PRIORITY_RANK: Record<RequirementPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3
}

const PRIORITY_TONES: Record<TaskPriority, string> = {
  urgent: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/25',
  high: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25',
  medium: 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)] border-[var(--border-hairline)]',
  low: 'bg-[var(--bg-subtle)] text-[var(--ink-muted)] border-[var(--border-hairline)]'
}

export function getPriorityMeta(priority: TaskPriority): { label: string; tone: string } {
  return {
    label: t(`priority.${priority}`),
    tone: PRIORITY_TONES[priority]
  }
}

export const ROLE_LABELS: Record<TboatRole, string> = {
  get owner() {
    return getRoleLabel('owner')
  },
  get admin() {
    return getRoleLabel('admin')
  },
  get member() {
    return getRoleLabel('member')
  },
  get viewer() {
    return getRoleLabel('viewer')
  }
}

export const PRIORITY_LABELS: Record<TaskPriority, { label: string; tone: string }> = {
  get urgent() {
    return getPriorityMeta('urgent')
  },
  get high() {
    return getPriorityMeta('high')
  },
  get medium() {
    return getPriorityMeta('medium')
  },
  get low() {
    return getPriorityMeta('low')
  }
}

export function basename(filePath: string | null | undefined): string {
  if (!filePath) return ''
  const trimmed = filePath.replace(/[/\\]+$/, '')
  const parts = trimmed.split(/[/\\]/)
  return parts[parts.length - 1] || trimmed
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export type RequirementConversation = LocalSessionSummary | {
  kind: 'group_chat'
  latestMessageSeq: number
  status: 'idle' | 'running'
  hasPendingPrompt: boolean
  lastMessageAt: string | null
  unread: number
}

export function sortSessions(list: readonly LocalSessionSummary[]): LocalSessionSummary[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    const newestFirst = (b.lastUserMessageAt ? Date.parse(b.lastUserMessageAt) : 0) -
      (a.lastUserMessageAt ? Date.parse(a.lastUserMessageAt) : 0)
    return newestFirst || Date.parse(b.createdAt) - Date.parse(a.createdAt)
  })
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return t('time.never')
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sec = Math.floor((Date.now() - d.getTime()) / 1000)
  if (sec < 10) return t('time.justNow')
  if (sec < 60) return t('time.secondsAgo', { count: sec })
  const min = Math.floor(sec / 60)
  if (min < 60) return t('time.minutesAgo', { count: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return t('time.hoursAgo', { count: hr })
  const day = Math.floor(hr / 24)
  if (day < 7) return t('time.daysAgo', { count: day })
  return d.toLocaleDateString(getIntlLocale(), { month: '2-digit', day: '2-digit' })
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString(getIntlLocale(), { hour: '2-digit', minute: '2-digit' })
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(getIntlLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function formatToolLabel(prefix: string, name: string, title?: string): string {
  const trimmed = title?.trim()
  if (!trimmed || trimmed === name) return prefix
  if (trimmed === prefix || trimmed.startsWith(prefix)) return trimmed
  return `${prefix} · ${trimmed}`
}

export function humanizeToolTitle(name: string, title?: string, kind?: string): string {
  const lower = `${name} ${kind ?? ''} ${title ?? ''}`.toLowerCase()
  if (lower.includes('read_skill') || lower.includes('list_skills') || lower.includes('tboat')) {
    return formatToolLabel(t('tool.teamCapability'), name, title)
  }
  if (lower.includes('read') || lower.includes('view') || lower.includes('cat') || lower.includes('list')) {
    return formatToolLabel(t('tool.readFile'), name, title)
  }
  if (
    lower.includes('edit') ||
    lower.includes('write') ||
    lower.includes('patch') ||
    lower.includes('filechange') ||
    lower.includes('file_change')
  ) {
    return formatToolLabel(t('tool.editFile'), name, title)
  }
  if (lower.includes('search') || lower.includes('web')) {
    return formatToolLabel(t('tool.webSearch'), name, title)
  }
  if (
    lower.includes('command') ||
    lower.includes('exec') ||
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('terminal')
  ) {
    return formatToolLabel(t('tool.runCommand'), name, title)
  }
  if (lower.includes('mcp')) {
    return formatToolLabel(t('tool.teamTool'), name, title)
  }
  return title?.trim() || t('tool.genericWithName', { name })
}

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return s.length >= 2 ? s : `skill-${Date.now().toString(36).slice(-5)}`
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export interface DiffLine {
  type: 'same' | 'added' | 'removed'
  text: string
}

export function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const before = beforeText.split('\n')
  const after = afterText.split('\n')
  const m = before.length
  const n = after.length
  if (m * n > 200_000) {
    return [
      ...before.map((text) => ({ type: 'removed' as const, text })),
      ...after.map((text) => ({ type: 'added' as const, text }))
    ]
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] =
        before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const rows: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      rows.push({ type: 'same', text: before[i++] })
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'removed', text: before[i++] })
    } else {
      rows.push({ type: 'added', text: after[j++] })
    }
  }
  while (i < m) rows.push({ type: 'removed', text: before[i++] })
  while (j < n) rows.push({ type: 'added', text: after[j++] })
  return rows
}

// ─── Phase 5 Agent Control Helpers ──────────────────────────────────────────

export function cleanShellCommand(raw?: string | null): string {
  if (!raw) return ''
  let s = raw.trim()
  // Strip common shell wrappers like /bin/zsh -lc "..." or bash -c '...'
  const wrapped = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/i.exec(s)
  if (wrapped) {
    s = wrapped[2].trim()
  } else {
    s = s.replace(/^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+/i, '').trim()
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      s = s.slice(1, -1).trim()
    } else if ((s.startsWith("'") || s.startsWith('"')) && s.indexOf(s[0], 1) === -1) {
      // Handle truncated shell titles where the closing quote was cut off
      s = s.slice(1).trim()
    }
  }
  return s.replace(/\s+/g, ' ')
}

const TOOL_TITLE_PREFIX_RE =
  /^(?:Run command|Read file|Edit file|Search|Web search|Search Memory|Save Memory|Update Memory|Search Skill|Read Skill|Save Skill|Update Skill|Invoke Team Skill(?: \/ MCP)?|Tool call|执行命令|运行命令|读取文件|查看文件|列出文件|修改文件|编辑文件|写入文件|检索记忆|保存记忆|更新记忆|检索技能|读取技能|保存技能|更新技能|调用团队能力|读取团队能力|调用团队 Skill(?: \/ MCP)?|网页搜索|检索信息|调用团队工具|调用工具|工具调用)[\s:：·-]+/i

function truncateToolTarget(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length > 96) return `${trimmed.slice(0, 93)}...`
  return trimmed
}

export type FileChangeBlock = Extract<LocalMessageBlock, { type: 'file_change' }>

export interface AggregatedFileChange {
  id: string
  path: string
  normalizedPath: string
  kind: FileChangeBlock['kind']
  additions: number
  deletions: number
  editCount: number
}

export interface AggregatedFileChangesResult {
  files: AggregatedFileChange[]
  uniqueCount: number
  totalEdits: number
  additions: number
  deletions: number
}

export function normalizeFileChangePath(rawPath: string | null | undefined): string {
  if (!rawPath) return ''
  let normalized = rawPath.trim().replace(/\\/g, '/')
  if (!normalized) return ''
  normalized = normalized.startsWith('//')
    ? `//${normalized.slice(2).replace(/\/{2,}/g, '/')}`
    : normalized.replace(/\/{2,}/g, '/')
  normalized = normalized.replace(/^(?:\.\/)+/, '')
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

export function aggregateFileChangeBlocks(
  blocks: ReadonlyArray<FileChangeBlock>
): AggregatedFileChangesResult {
  const byKey = new Map<string, AggregatedFileChange>()
  let totalAdditions = 0
  let totalDeletions = 0

  for (const block of blocks) {
    const normalizedPath = normalizeFileChangePath(block.path)
    const key = normalizedPath || `__id:${block.id}`
    const additions =
      typeof block.additions === 'number' && Number.isFinite(block.additions) && block.additions > 0
        ? block.additions
        : 0
    const deletions =
      typeof block.deletions === 'number' && Number.isFinite(block.deletions) && block.deletions > 0
        ? block.deletions
        : 0

    totalAdditions += additions
    totalDeletions += deletions

    const existing = byKey.get(key)
    if (!existing) {
      const displayPath = block.path?.trim() || normalizedPath || block.path || ''
      byKey.set(key, {
        id: block.id,
        path: displayPath,
        normalizedPath: normalizedPath || displayPath,
        kind: block.kind,
        additions,
        deletions,
        editCount: 1
      })
    } else {
      existing.additions += additions
      existing.deletions += deletions
      existing.editCount += 1
      if (!(existing.kind === 'added' && block.kind === 'modified')) {
        existing.kind = block.kind
      }
      const trimmedPath = block.path?.trim()
      if (trimmedPath && existing.path.startsWith('./') && !trimmedPath.startsWith('./')) {
        existing.path = trimmedPath
      }
    }
  }

  const files = Array.from(byKey.values())
  return {
    files,
    uniqueCount: files.length,
    totalEdits: blocks.length,
    additions: totalAdditions,
    deletions: totalDeletions
  }
}

export const OPAQUE_CIPHERTEXT_MIN_BODY_LENGTH = 20
export const OPAQUE_FERNET_CIPHERTEXT_RE = new RegExp(
  `^gAAAAAB[A-Za-z0-9_-]{${OPAQUE_CIPHERTEXT_MIN_BODY_LENGTH},}(?:={0,2}|…|\\.\\.\\.)?$`
)

export const SUBAGENT_COLLAB_TOOL_KIND = 'subagent_collab'
export const SUBAGENT_COLLAB_TOOL_NAMES: ReadonlySet<string> = new Set([
  'collabagenttoolcall',
  'subagentactivity'
])
const SUBAGENT_COLLAB_TARGET_KEYS = [
  'target',
  'receiver',
  'receiverName',
  'receiver_name',
  'agent',
  'agentName',
  'agent_name',
  'title',
  'name',
  'subagent_id',
  'subagentId'
] as const
const SUBAGENT_COLLAB_TARGET_ARRAY_KEYS = [
  'targets',
  'receivers',
  'receiverNames',
  'agents',
  'subagent_ids',
  'subagentIds'
] as const
const SUBAGENT_COLLAB_ACTION_KEYS = ['tool', 'action', 'kind', 'operation'] as const
const SUBAGENT_COLLAB_MAX_DISPLAY_TARGETS = 3
const SUBAGENT_COLLAB_PREVIEW_TARGETS = 2
export const SUBAGENT_NATIVE_ROOT_PREFIX_RE = /^\/root\//
const SUBAGENT_COLLAB_TITLE_SEPARATOR_RE = /[:：]/

/** Returns true when a trimmed string looks like opaque Fernet ciphertext (e.g. Codex encrypted prompt/message). */
export function isOpaqueCiphertext(text: string | null | undefined): boolean {
  if (!text) return false
  return OPAQUE_FERNET_CIPHERTEXT_RE.test(text.trim())
}

/** Strips opaque Fernet ciphertext values/lines so raw base64 tokens never render in the UI. */
export function sanitizeSubagentText(text: string | null | undefined): string {
  if (!text) return ''
  const trimmed = text.trim()
  if (!trimmed || OPAQUE_FERNET_CIPHERTEXT_RE.test(trimmed)) return ''
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  let removed = false
  const kept = lines.filter((line) => {
    if (OPAQUE_FERNET_CIPHERTEXT_RE.test(line.trim())) {
      removed = true
      return false
    }
    return true
  })
  return removed ? kept.join('\n').trim() : text
}

export type ToolActivityCategory =
  | 'browser'
  | 'computer'
  | 'command'
  | 'read'
  | 'edit'
  | 'search'
  | 'skill'
  | 'subagent'
  | 'tool'

const BROWSER_TITLE_RE =
  /^(?:内置浏览器|內建瀏覽器|Built-in Browser)\s*[·:\-]\s*(.+)$/i

const COMPUTER_TITLE_RE =
  /^(?:桌面操控|桌面操作|桌面控制|電腦操控|電腦操作|Computer\s*Use)(?:\s*[·:\-]\s*(.+))?$/i

const COMPUTER_CANONICAL_LABEL_TO_TOOL: ReadonlyMap<string, ComputerToolName> = (() => {
  const map = new Map<string, ComputerToolName>()
  for (const def of COMPUTER_TOOL_DEFINITIONS) {
    map.set(def.name.toLowerCase(), def.name)
    map.set(def.action.toLowerCase(), def.name)
    map.set(def.cliCommand.toLowerCase(), def.name)
    map.set(def.defaultLabel.toLowerCase(), def.name)
  }
  const legacyAliases: ReadonlyArray<readonly [string, ComputerToolName]> = [
    ['检查能力', 'computer_capabilities'],
    ['檢查能力', 'computer_capabilities'],
    ['检查桌面操控能力', 'computer_capabilities'],
    ['檢查桌面操控能力', 'computer_capabilities'],
    ['检查权限', 'computer_permissions'],
    ['檢查權限', 'computer_permissions'],
    ['检查桌面权限', 'computer_permissions'],
    ['檢查桌面權限', 'computer_permissions'],
    ['查看运行应用', 'computer_list_apps'],
    ['檢視執行中應用', 'computer_list_apps'],
    ['列出运行中应用', 'computer_list_apps'],
    ['列出執行中應用程式', 'computer_list_apps'],
    ['查看窗口列表', 'computer_list_windows'],
    ['檢視視窗列表', 'computer_list_windows'],
    ['列出应用窗口', 'computer_list_windows'],
    ['列出應用程式視窗', 'computer_list_windows'],
    ['inspect app state', 'computer_get_app_state'],
    ['读取界面树', 'computer_get_app_state'],
    ['讀取介面樹', 'computer_get_app_state'],
    ['screenshot window', 'computer_screenshot'],
    ['截取窗口画面', 'computer_screenshot'],
    ['截取視窗畫面', 'computer_screenshot'],
    ['擷取視窗畫面', 'computer_screenshot'],
    ['等待界面状态', 'computer_wait'],
    ['等待介面狀態', 'computer_wait'],
    ['启动应用', 'computer_launch_app'],
    ['啟動應用', 'computer_launch_app'],
    ['啟動應用程式', 'computer_launch_app'],
    ['点击元素', 'computer_click'],
    ['點擊元素', 'computer_click'],
    ['辅助操作', 'computer_secondary_action'],
    ['輔助操作', 'computer_secondary_action'],
    ['右键菜单操作', 'computer_secondary_action'],
    ['滚动窗口', 'computer_scroll'],
    ['捲動視窗', 'computer_scroll'],
    ['拖拽元素', 'computer_drag'],
    ['拖曳元素', 'computer_drag'],
    ['输入文本', 'computer_type_text'],
    ['輸入文字', 'computer_type_text'],
    ['按键操作', 'computer_press_key'],
    ['按鍵操作', 'computer_press_key'],
    ['按下按键', 'computer_press_key'],
    ['按下按鍵', 'computer_press_key'],
    ['press hotkey', 'computer_hotkey'],
    ['组合快捷键', 'computer_hotkey'],
    ['組合快速鍵', 'computer_hotkey'],
    ['发送快捷键', 'computer_hotkey'],
    ['傳送快速鍵', 'computer_hotkey'],
    ['粘贴文本', 'computer_paste_text'],
    ['貼上文字', 'computer_paste_text'],
    ['设置控件值', 'computer_set_value'],
    ['設定控制項值', 'computer_set_value']
  ]
  for (const [alias, toolName] of legacyAliases) {
    if (!map.has(alias)) {
      map.set(alias, toolName)
    }
  }
  return map
})()

const NON_COMPUTER_STRUCTURED_KINDS = new Set([
  'commandexecution',
  'filechange',
  'websearch',
  'command',
  'shell',
  'bash',
  'terminal',
  'read',
  'edit',
  'write',
  'search'
])

const NON_COMPUTER_DISALLOWED_INPUT_KEYS = [
  'CommandLine',
  'command_line',
  'command',
  'cmd',
  'script',
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath'
] as const

function splitTrailingParenthetical(raw: string): { head: string; detail: string } {
  const trimmed = raw.trim()
  if (!trimmed.endsWith(')')) return { head: trimmed, detail: '' }
  let depth = 0
  let openIdx = -1
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const ch = trimmed[i]
    if (ch === ')') {
      depth += 1
    } else if (ch === '(') {
      depth -= 1
      if (depth === 0) {
        openIdx = i
        break
      }
    }
  }
  if (openIdx <= 0) return { head: trimmed, detail: '' }
  const head = trimmed.slice(0, openIdx).trim()
  const detail = trimmed.slice(openIdx + 1, -1).trim()
  if (!head || !detail) return { head: trimmed, detail: '' }
  return { head, detail }
}

function resolveComputerToolFromLabel(rawLabel: string): ComputerToolName | null {
  const trimmed = rawLabel.trim()
  if (!trimmed) return null
  const direct = resolveCanonicalComputerToolName(trimmed)
  if (direct) return direct
  const normalized = trimmed.toLowerCase()
  const fromMap = COMPUTER_CANONICAL_LABEL_TO_TOOL.get(normalized)
  if (fromMap) return fromMap
  const normalizedAction = normalized.replace(/[\s-]+/g, '_') as ComputerToolAction
  return COMPUTER_TOOL_BY_ACTION[normalizedAction]?.name ?? null
}

function formatFiniteCoordPair(x: unknown, y: unknown): string {
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    return `(${Math.round(x)}, ${Math.round(y)})`
  }
  return ''
}

function formatElementIndex(val: unknown): string {
  return typeof val === 'number' && Number.isFinite(val) ? `#${Math.trunc(val)}` : ''
}

function extractComputerToolTarget(
  toolName: ComputerToolName | null,
  rec: Record<string, unknown> | null,
  fallbackDetail: string
): string {
  const appPart = readFirstRecordString(rec, ['app', 'appName', 'bundleId', 'application'])
  const parts: string[] = []
  const pushUnique = (val: string): void => {
    const clean = val.trim()
    if (clean && !parts.includes(clean)) {
      parts.push(clean)
    }
  }

  switch (toolName) {
    case 'computer_capabilities':
    case 'computer_list_apps':
      return ''
    case 'computer_permissions': {
      const idPart = readFirstRecordString(rec, ['id'])
      return idPart || fallbackDetail
    }
    case 'computer_list_windows':
    case 'computer_launch_app':
      return appPart || fallbackDetail
    case 'computer_get_app_state': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['query']) || formatElementIndex(rec?.rootElementIndex))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_screenshot': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['windowTitle']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_wait': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['text', 'enabled', 'windowTitle']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_click': {
      pushUnique(appPart)
      pushUnique(formatElementIndex(rec?.elementIndex) || formatFiniteCoordPair(rec?.x, rec?.y))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_secondary_action': {
      pushUnique(appPart)
      pushUnique(formatElementIndex(rec?.elementIndex))
      pushUnique(readFirstRecordString(rec, ['action']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_scroll': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['direction']))
      pushUnique(formatElementIndex(rec?.elementIndex) || formatFiniteCoordPair(rec?.x, rec?.y))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_drag': {
      pushUnique(appPart)
      const fromPart =
        formatElementIndex(rec?.fromElementIndex) || formatFiniteCoordPair(rec?.fromX, rec?.fromY)
      const toPart =
        formatElementIndex(rec?.toElementIndex) || formatFiniteCoordPair(rec?.toX, rec?.toY)
      if (fromPart && toPart) {
        pushUnique(`${fromPart} → ${toPart}`)
      } else {
        pushUnique(fromPart || toPart)
      }
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_type_text': {
      pushUnique(appPart)
      pushUnique(formatElementIndex(rec?.elementIndex))
      pushUnique(readFirstRecordString(rec, ['text']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_press_key':
    case 'computer_hotkey': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['key']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_paste_text': {
      pushUnique(appPart)
      pushUnique(readFirstRecordString(rec, ['text']))
      return parts.join(' · ') || fallbackDetail
    }
    case 'computer_set_value': {
      pushUnique(appPart)
      pushUnique(formatElementIndex(rec?.elementIndex))
      pushUnique(readFirstRecordString(rec, ['value']))
      return parts.join(' · ') || fallbackDetail
    }
    default: {
      pushUnique(appPart)
      pushUnique(
        readFirstRecordString(rec, [
          'windowTitle',
          'query',
          'action',
          'direction',
          'key',
          'text',
          'value',
          'id'
        ]) ||
          formatElementIndex(rec?.elementIndex) ||
          formatFiniteCoordPair(rec?.x, rec?.y)
      )
      return parts.join(' · ') || fallbackDetail
    }
  }
}

const BROWSER_RAW_TOOL_LABELS: Record<string, [string, string]> = {
  browser_tabs: ['查看标签页', 'List Tabs'],
  browser_open_url: ['打开网页', 'Open URL'],
  browser_navigate: ['跳转页面', 'Navigate'],
  browser_back: ['后退', 'Go Back'],
  browser_forward: ['前进', 'Go Forward'],
  browser_reload: ['刷新页面', 'Reload'],
  browser_snapshot: ['页面快照', 'Snapshot'],
  browser_screenshot: ['截取页面', 'Screenshot'],
  browser_click: ['点击元素', 'Click'],
  browser_fill: ['填写输入', 'Fill Input'],
  browser_type: ['输入文本', 'Type Text'],
  browser_press: ['按键操作', 'Press Key'],
  browser_select: ['选择选项', 'Select Option'],
  browser_hover: ['悬停元素', 'Hover'],
  browser_scroll: ['滚动页面', 'Scroll'],
  browser_wait: ['等待状态', 'Wait'],
  browser_eval: ['执行脚本', 'Evaluate JS'],
  browser_get_text: ['读取文本', 'Read Text'],
  browser_console: ['控制台日志', 'Console Logs'],
  browser_network: ['网络请求', 'Network Logs']
}

function compactDisplayUrl(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.replace(/^https?:\/\//i, '').replace(/\/$/, '') || trimmed
}

function tryParseJsonRecord(raw?: string): Record<string, unknown> | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore non-JSON inputs
  }
  return null
}

const MEMORY_TOOL_RE =
  /(?:^|[^a-zA-Z0-9]|_)(search_memory|list_memory_summaries|get_memories|save_memory|update_memory)(?:$|[^a-zA-Z0-9_])/i
const SKILL_TOOL_RE =
  /(?:^|[^a-zA-Z0-9]|_)(search_skill|read_skill|save_skill|update_skill)(?:$|[^a-zA-Z0-9_])/i
const SUBAGENT_TOOL_RE =
  /(?:^|[^a-zA-Z0-9]|_)(subagent_(?:list_engines|spawn|list|status|wait|read|send|stop|reply|ask_parent|report_done|deny_approval|approve_once|keep_open))(?:$|[^a-zA-Z0-9_])/i

const SUBAGENT_TOOL_LABELS: Record<string, [string, string]> = {
  subagent_list_engines: ['查看可用引擎', 'List Engines'],
  subagent_spawn: ['启动子 Agent', 'Spawn Subagent'],
  subagent_list: ['列出子 Agent', 'List Subagents'],
  subagent_status: ['查看子 Agent 状态', 'Subagent Status'],
  subagent_wait: ['等待子 Agent', 'Wait Subagents'],
  subagent_read: ['读取子 Agent 轨迹', 'Read Subagent Trace'],
  subagent_send: ['发送子 Agent 指令', 'Send to Subagent'],
  subagent_stop: ['停止子 Agent', 'Stop Subagent'],
  subagent_reply: ['回复子 Agent', 'Reply to Subagent'],
  subagent_ask_parent: ['询问父 Agent', 'Ask Parent'],
  subagent_report_done: ['汇报子任务完成', 'Report Done'],
  subagent_deny_approval: ['拒绝子 Agent 审批', 'Deny Subagent Approval'],
  subagent_approve_once: ['单次放行子 Agent', 'Approve Subagent Once'],
  subagent_keep_open: ['保持子 Agent 运行', 'Keep Subagent Open']
}

function readFirstRecordString(
  rec: Record<string, unknown> | null | undefined,
  keys: readonly string[]
): string {
  if (!rec) return ''
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function extractTargetFromRecord(rec: Record<string, unknown>): string {
  const nestedRaw = rec.Arguments ?? rec.arguments ?? rec.args
  if (nestedRaw !== undefined) {
    const nested =
      typeof nestedRaw === 'string'
        ? tryParseJsonRecord(nestedRaw)
        : nestedRaw && typeof nestedRaw === 'object' && !Array.isArray(nestedRaw)
          ? (nestedRaw as Record<string, unknown>)
          : null
    if (nested) {
      const nestedTarget = extractTargetFromRecord(nested)
      if (nestedTarget) return nestedTarget
    }
  }
  if (typeof rec.url === 'string' && rec.url.trim()) {
    return compactDisplayUrl(rec.url)
  }
  if (typeof rec.query === 'string' && rec.query.trim()) {
    return rec.query.trim()
  }
  if (typeof rec.question === 'string' && rec.question.trim()) {
    return rec.question.trim()
  }
  if (Array.isArray(rec.queries)) {
    const joined = rec.queries
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .join(', ')
    if (joined) return joined
  }
  if (typeof rec.title === 'string' && rec.title.trim()) {
    return rec.title.trim()
  }
  if (typeof rec.name === 'string' && rec.name.trim()) {
    return rec.name.trim()
  }
  if (typeof rec.slug === 'string' && rec.slug.trim()) {
    return rec.slug.trim()
  }
  if (Array.isArray(rec.tags)) {
    const joinedTags = rec.tags
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .slice(0, 4)
      .join(', ')
    const scopeStr = typeof rec.scope === 'string' && rec.scope.trim() ? rec.scope.trim() : ''
    if (scopeStr && joinedTags) return `${scopeStr}: ${joinedTags}`
    if (joinedTags) return joinedTags
    if (scopeStr) return scopeStr
  } else if (typeof rec.scope === 'string' && rec.scope.trim() && !rec.content) {
    return rec.scope.trim()
  }
  if (Array.isArray(rec.ids)) {
    const validIds = rec.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (validIds.length === 1) return validIds[0]!.trim()
    if (validIds.length > 1) return `${validIds.length} items`
  }
  const reqBatchRaw = Array.isArray(rec.requirementIds)
    ? rec.requirementIds
    : Array.isArray(rec.requirementCodes)
      ? rec.requirementCodes
      : null
  if (reqBatchRaw) {
    const validReqs = reqBatchRaw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (validReqs.length === 1) return validReqs[0]!.trim()
    if (validReqs.length > 1) return `${validReqs.length} items`
  }
  if (typeof rec.command === 'string' && rec.command.trim()) {
    return cleanShellCommand(rec.command)
  }
  const pathVal = rec.path ?? rec.filePath ?? rec.file_path
  if (typeof pathVal === 'string' && pathVal.trim()) {
    return pathVal.trim()
  }
  const refOrSel =
    typeof rec.ref === 'string' && rec.ref.trim()
      ? rec.ref.trim()
      : typeof rec.selector === 'string' && rec.selector.trim()
        ? rec.selector.trim()
        : ''
  const secondaryVal =
    typeof rec.value === 'string' && rec.value.trim()
      ? rec.value.trim()
      : typeof rec.text === 'string' && rec.text.trim()
        ? rec.text.trim()
        : typeof rec.key === 'string' && rec.key.trim()
          ? rec.key.trim()
          : ''
  if (refOrSel && secondaryVal) return `${refOrSel} · ${secondaryVal}`
  if (refOrSel) return refOrSel
  if (secondaryVal) return secondaryVal
  if (typeof rec.expression === 'string' && rec.expression.trim()) {
    return rec.expression.replace(/\s+/g, ' ').trim()
  }
  if (typeof rec.direction === 'string' && rec.direction.trim()) {
    return rec.direction.trim()
  }
  if (typeof rec.loadState === 'string' && rec.loadState.trim()) {
    return rec.loadState.trim()
  }
  if (typeof rec.urlIncludes === 'string' && rec.urlIncludes.trim()) {
    return rec.urlIncludes.trim()
  }
  return ''
}

export interface ToolInputEntry {
  key: string
  value: string
}

export function parseToolInputEntries(input?: string): ToolInputEntry[] | null {
  const rec = tryParseJsonRecord(input)
  if (!rec) return null
  const keys = Object.keys(rec)
  if (keys.length === 0 || keys.length > 8) return null
  const entries: ToolInputEntry[] = []
  for (const key of keys) {
    const val = rec[key]
    if (val === undefined) continue
    if (typeof val === 'string') {
      const cleaned = sanitizeSubagentText(val)
      if (!cleaned && val.trim()) continue
      entries.push({ key, value: cleaned })
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      entries.push({ key, value: String(val) })
    } else if (Array.isArray(val) && val.every((item) => typeof item !== 'object' || item === null)) {
      const cleanedItems = val
        .map((item) => (typeof item === 'string' ? sanitizeSubagentText(item) : String(item)))
        .filter((item) => item.length > 0)
      if (cleanedItems.length === 0 && val.length > 0) continue
      entries.push({ key, value: cleanedItems.join(', ') })
    } else {
      return null
    }
  }
  return entries.length > 0 ? entries : null
}

function stripCiphertextFromJsonValue(
  value: unknown,
  state: { stripped: boolean }
): unknown {
  if (typeof value === 'string') {
    if (isOpaqueCiphertext(value)) {
      state.stripped = true
      return undefined
    }
    const cleaned = sanitizeSubagentText(value)
    if (cleaned !== value) state.stripped = true
    return cleaned
  }
  if (Array.isArray(value)) {
    const next = value
      .map((item) => stripCiphertextFromJsonValue(item, state))
      .filter((item) => item !== undefined)
    return next.length > 0 || value.length === 0 ? next : undefined
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let kept = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = stripCiphertextFromJsonValue(v, state)
      if (cleaned !== undefined) {
        out[k] = cleaned
        kept += 1
      }
    }
    return kept > 0 ? out : undefined
  }
  return value
}

export function formatToolInputRawDisplay(input?: string): string {
  if (!input) return ''
  const trimmed = input.trim()
  if (!trimmed || isOpaqueCiphertext(trimmed)) return ''
  const rec = tryParseJsonRecord(trimmed)
  if (rec) {
    const state = { stripped: false }
    const cleaned = stripCiphertextFromJsonValue(rec, state)
    if (!cleaned || (typeof cleaned === 'object' && Object.keys(cleaned as Record<string, unknown>).length === 0)) {
      return ''
    }
    return state.stripped ? JSON.stringify(cleaned, null, 2) : trimmed
  }
  return sanitizeSubagentText(trimmed).trim()
}

export function formatToolOutputDisplay(raw?: string, isError = false): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (!trimmed || isOpaqueCiphertext(trimmed)) return ''
  const rec = tryParseJsonRecord(trimmed)
  if (rec) {
    if (isError && typeof rec.message === 'string' && rec.message.trim()) {
      return sanitizeSubagentText(rec.message).trim()
    }
    if (Array.isArray(rec.content)) {
      const parts: string[] = []
      for (const item of rec.content) {
        if (!item || typeof item !== 'object') continue
        const obj = item as Record<string, unknown>
        if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
          const cleanPart = sanitizeSubagentText(obj.text).trim()
          if (cleanPart) parts.push(cleanPart)
        } else if (obj.type === 'image') {
          parts.push(`[image: ${typeof obj.mimeType === 'string' ? obj.mimeType : 'image'}]`)
        }
      }
      if (parts.length > 0) return parts.join('\n\n')
    }
    const state = { stripped: false }
    const cleaned = stripCiphertextFromJsonValue(rec, state)
    if (state.stripped) {
      if (!cleaned || (typeof cleaned === 'object' && Object.keys(cleaned as Record<string, unknown>).length === 0)) {
        return ''
      }
      return JSON.stringify(cleaned, null, 2)
    }
  }
  return sanitizeSubagentText(trimmed).trim()
}

export function summarizeToolActivity(
  name: string,
  title?: string,
  kind?: string,
  input?: string
): { verb: string; target: string; category: ToolActivityCategory } {
  const cleanTitle = title?.trim() || ''
  const cleanLower = cleanTitle.toLowerCase()
  const inputRec = tryParseJsonRecord(input)
  const nestedServer = readFirstRecordString(inputRec, ['ServerName', 'serverName', 'server', 'mcpServer'])
  const nestedTool = readFirstRecordString(inputRec, ['ToolName', 'toolName', 'tool'])
  const isMcpWrapper =
    Boolean(nestedServer && nestedTool) ||
    `${name} ${kind ?? ''} ${cleanTitle}`.toLowerCase().includes('call_mcp_tool')
  const nameKindLower = `${name} ${kind ?? ''} ${nestedServer} ${nestedTool}`.toLowerCase()
  const argTarget = inputRec ? extractTargetFromRecord(inputRec) : ''

  const kindLower = (kind ?? '').trim().toLowerCase()
  const nameLower = name.trim().toLowerCase()
  const isSubagentCollab =
    kindLower === SUBAGENT_COLLAB_TOOL_KIND || SUBAGENT_COLLAB_TOOL_NAMES.has(nameLower)

  // 0a. Native Codex subagent delegation / sync events on parent timeline
  if (isSubagentCollab) {
    const safeTitle = sanitizeSubagentText(cleanTitle).trim()
    const safeTitleLower = safeTitle.toLowerCase()
    const isRawInternalTitle =
      !safeTitle ||
      safeTitleLower === SUBAGENT_COLLAB_TOOL_KIND ||
      SUBAGENT_COLLAB_TOOL_NAMES.has(safeTitleLower)

    const extractCollabTargetFromRecord = (rec: Record<string, unknown> | null): string => {
      if (!rec) return ''
      for (const key of SUBAGENT_COLLAB_TARGET_KEYS) {
        const val = rec[key]
        if (typeof val === 'string') {
          const clean = sanitizeSubagentText(val).replace(SUBAGENT_NATIVE_ROOT_PREFIX_RE, '').trim()
          if (clean) return clean
        }
      }
      for (const arrKey of SUBAGENT_COLLAB_TARGET_ARRAY_KEYS) {
        const arr = rec[arrKey]
        if (Array.isArray(arr) && arr.length > 0) {
          const names = arr
            .filter((item): item is string => typeof item === 'string')
            .map((item) => sanitizeSubagentText(item).replace(SUBAGENT_NATIVE_ROOT_PREFIX_RE, '').trim())
            .filter(Boolean)
          if (names.length > 0) {
            return names.length <= SUBAGENT_COLLAB_MAX_DISPLAY_TARGETS
              ? names.join(', ')
              : `${names.slice(0, SUBAGENT_COLLAB_PREVIEW_TARGETS).join(', ')} +${names.length - SUBAGENT_COLLAB_PREVIEW_TARGETS}`
          }
        }
      }
      return ''
    }

    const fallbackCollabVerb = (): string => {
      const rawAction = readFirstRecordString(inputRec, SUBAGENT_COLLAB_ACTION_KEYS).toLowerCase()
      if (rawAction.includes('spawn') || rawAction === 'started') {
        return t('chat.tools.collab.spawn')
      }
      if (rawAction.includes('followup') || rawAction.includes('follow_up')) {
        return t('chat.tools.collab.followup')
      }
      if (rawAction.includes('send') || rawAction.includes('interact') || rawAction.includes('message')) {
        return t('chat.tools.collab.send')
      }
      if (rawAction.includes('wait')) {
        return t('chat.tools.collab.wait')
      }
      if (rawAction.includes('close')) {
        return t('chat.tools.collab.close')
      }
      return t('chat.tools.collab.default')
    }

    let verb = ''
    let target = ''
    if (!isRawInternalTitle) {
      const colonIdx = safeTitle.search(SUBAGENT_COLLAB_TITLE_SEPARATOR_RE)
      if (colonIdx > 0) {
        const left = safeTitle.slice(0, colonIdx).trim()
        const right = safeTitle.slice(colonIdx + 1).trim()
        verb = left || fallbackCollabVerb()
        target = sanitizeSubagentText(right).replace(SUBAGENT_NATIVE_ROOT_PREFIX_RE, '').trim()
      } else {
        verb = safeTitle
      }
    } else {
      verb = fallbackCollabVerb()
    }

    if (!target) {
      target = extractCollabTargetFromRecord(inputRec)
    }

    return {
      verb,
      target: truncateToolTarget(target),
      category: 'subagent'
    }
  }

  // 0. Built-in browser MCP tools (must match BEFORE generic tboat_ team skill check)
  const browserTitleMatch = BROWSER_TITLE_RE.exec(cleanTitle)
  if (
    browserTitleMatch ||
    nameKindLower.includes('tboat_browser') ||
    nameKindLower.includes('tboat-browser') ||
    nameKindLower.includes('browser_')
  ) {
    let actionVerb = browserTitleMatch?.[1]?.trim() || cleanTitle || name
    let parenTarget = ''
    const parenMatch = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(actionVerb)
    if (parenMatch) {
      actionVerb = parenMatch[1].trim()
      parenTarget = compactDisplayUrl(parenMatch[2].trim())
    }
    if (!browserTitleMatch) {
      const rawBrowserMatch = /(?:^|[:./\s]|__)(browser_[a-z0-9_]+)$/i.exec(actionVerb)
      const knownBrowserLabel = rawBrowserMatch
        ? BROWSER_RAW_TOOL_LABELS[rawBrowserMatch[1]!.toLowerCase()]
        : undefined
      if (knownBrowserLabel) {
        const zh = getIntlLocale().startsWith('zh')
        actionVerb = zh ? knownBrowserLabel[0] : knownBrowserLabel[1]
      }
    }
    return {
      verb: actionVerb,
      target: truncateToolTarget(argTarget || parenTarget),
      category: 'browser'
    }
  }

  // 0b. Computer Use MCP tools (must match BEFORE generic tboat_ team skill and MCP fallback)
  // Match ONLY structured server/tool identifiers (exact 17 canonical tools or explicit `tboat[-_]computer`
  // server), plus formatted `Computer Use · ...` titles on non-shell/non-file blocks — NEVER free-form
  // shell command or file path strings.
  const isMcpToolCallBlock =
    kindLower === 'mcptoolcall' ||
    kindLower === 'mcp_tool_call' ||
    nameLower === 'mcptoolcall' ||
    nameLower === 'mcp_tool_call'
  const isComputerServer =
    isComputerServerName(nestedServer) ||
    isComputerServerName(name) ||
    Boolean(parsePrefixedComputerMcpTool(name)) ||
    Boolean(parsePrefixedComputerMcpTool(nestedTool)) ||
    (isMcpToolCallBlock && Boolean(parsePrefixedComputerMcpTool(cleanTitle)))

  const structuredComputerTool: ComputerToolName | null =
    resolveCanonicalComputerToolName(name) ??
    (!nestedServer || isComputerServerName(nestedServer)
      ? resolveCanonicalComputerToolName(nestedTool)
      : null) ??
    (isMcpToolCallBlock ? resolveCanonicalComputerToolName(cleanTitle) : null)

  const canParseFormattedComputerTitle =
    !NON_COMPUTER_STRUCTURED_KINDS.has(kindLower) &&
    !NON_COMPUTER_STRUCTURED_KINDS.has(nameLower) &&
    (!nestedServer || isComputerServerName(nestedServer)) &&
    !readFirstRecordString(inputRec, NON_COMPUTER_DISALLOWED_INPUT_KEYS)

  const computerTitleMatch =
    structuredComputerTool || isComputerServer || canParseFormattedComputerTitle
      ? COMPUTER_TITLE_RE.exec(cleanTitle)
      : null

  if (structuredComputerTool || isComputerServer || computerTitleMatch) {
    const titleRemainder = computerTitleMatch?.[1]?.trim() || ''
    const { head: titleHead, detail: parenTarget } = titleRemainder
      ? splitTrailingParenthetical(titleRemainder)
      : { head: '', detail: '' }

    const canonicalComputerTool =
      structuredComputerTool ?? (titleHead ? resolveComputerToolFromLabel(titleHead) : null)

    const actionVerb = canonicalComputerTool
      ? t(COMPUTER_TOOL_BY_NAME[canonicalComputerTool].i18nKey)
      : titleHead || t('chat.tools.computer.default')

    const unwrappedArgsRaw = inputRec?.Arguments ?? inputRec?.arguments ?? inputRec?.args
    const computerRec =
      (typeof unwrappedArgsRaw === 'string'
        ? tryParseJsonRecord(unwrappedArgsRaw)
        : unwrappedArgsRaw && typeof unwrappedArgsRaw === 'object' && !Array.isArray(unwrappedArgsRaw)
          ? (unwrappedArgsRaw as Record<string, unknown>)
          : null) ?? inputRec

    const computerTarget = extractComputerToolTarget(
      canonicalComputerTool,
      computerRec,
      parenTarget
    )

    return {
      verb: actionVerb,
      target: truncateToolTarget(computerTarget),
      category: 'computer'
    }
  }

  // Strip any leading localized action prefix first, then unwrap shell wrappers like `/bin/zsh -lc '...'`
  let stripped = cleanTitle.replace(TOOL_TITLE_PREFIX_RE, '').trim()
  if (!stripped || stripped === name) {
    stripped = argTarget || (isMcpWrapper ? '' : input?.trim() || '')
  }
  const unwrapped = cleanShellCommand(stripped)
  const isRawKnowledgeToolId = (val: string): boolean => {
    const low = val.trim().toLowerCase()
    if (!low) return true
    return (
      low === 'call_mcp_tool' ||
      /^(?:mcp[_:/-]|tboat[_:/-])/.test(low) ||
      /^(?:search|save|update|read)_(?:memory|skill)$/.test(low) ||
      low === 'list_memory_summaries' ||
      low === 'get_memories'
    )
  }

  // 1. TBoat Option A memory & skill tool calls (`tboat-memory` / `tboat-skill`)
  const memoryMatch = MEMORY_TOOL_RE.exec(nameKindLower) ?? MEMORY_TOOL_RE.exec(cleanLower)
  const localizedMemoryVerb =
    cleanTitle.startsWith('检索记忆') || cleanLower.startsWith('search memory')
      ? 'search_memory'
      : cleanTitle.startsWith('查看记忆梗概') || cleanLower.startsWith('list memory summaries')
        ? 'list_memory_summaries'
        : cleanTitle.startsWith('读取记忆详情') || cleanLower.startsWith('read memories')
          ? 'get_memories'
          : cleanTitle.startsWith('更新记忆') || cleanLower.startsWith('update memory')
            ? 'update_memory'
            : cleanTitle.startsWith('保存记忆') || cleanLower.startsWith('save memory')
              ? 'save_memory'
              : null
  const matchedMemoryTool = memoryMatch?.[1]?.toLowerCase() ?? localizedMemoryVerb
  if (matchedMemoryTool) {
    const zh = getIntlLocale().startsWith('zh')
    const verb =
      matchedMemoryTool === 'search_memory'
        ? zh ? '检索记忆' : 'Search Memory'
        : matchedMemoryTool === 'list_memory_summaries'
          ? zh ? '查看记忆梗概' : 'List Memory Summaries'
          : matchedMemoryTool === 'get_memories'
            ? zh ? '读取记忆详情' : 'Read Memories'
            : matchedMemoryTool === 'update_memory'
              ? zh ? '更新记忆' : 'Update Memory'
              : zh ? '保存记忆' : 'Save Memory'
    const resolvedTarget =
      argTarget ||
      (unwrapped &&
      unwrapped.toLowerCase() !== verb.toLowerCase() &&
      !isRawKnowledgeToolId(unwrapped)
        ? unwrapped
        : '')
    return {
      verb,
      target: truncateToolTarget(resolvedTarget),
      category: 'skill'
    }
  }
  const skillMatch = SKILL_TOOL_RE.exec(nameKindLower) ?? SKILL_TOOL_RE.exec(cleanLower)
  const localizedSkillVerb =
    cleanTitle.startsWith('检索技能') || cleanLower.startsWith('search skill')
      ? 'search_skill'
      : cleanTitle.startsWith('读取技能') || cleanLower.startsWith('read skill')
        ? 'read_skill'
        : cleanTitle.startsWith('更新技能') || cleanLower.startsWith('update skill')
          ? 'update_skill'
          : cleanTitle.startsWith('保存技能') || cleanLower.startsWith('save skill')
            ? 'save_skill'
            : null
  const matchedSkillTool = skillMatch?.[1]?.toLowerCase() ?? localizedSkillVerb
  if (matchedSkillTool) {
    const zh = getIntlLocale().startsWith('zh')
    const verb =
      matchedSkillTool === 'search_skill'
        ? zh ? '检索技能' : 'Search Skill'
        : matchedSkillTool === 'read_skill'
          ? zh ? '读取技能' : 'Read Skill'
          : matchedSkillTool === 'update_skill'
            ? zh ? '更新技能' : 'Update Skill'
            : zh ? '保存技能' : 'Save Skill'
    const resolvedTarget =
      argTarget ||
      (unwrapped &&
      unwrapped.toLowerCase() !== verb.toLowerCase() &&
      !isRawKnowledgeToolId(unwrapped)
        ? unwrapped
        : '')
    return {
      verb,
      target: truncateToolTarget(resolvedTarget),
      category: 'skill'
    }
  }

  // 1b. TBoat cross-engine Subagent MCP tool calls (`tboat-subagent` / `tboat_subagent`)
  const subagentMatch = SUBAGENT_TOOL_RE.exec(nameKindLower) ?? SUBAGENT_TOOL_RE.exec(cleanLower)
  if (subagentMatch?.[1]) {
    const toolKey = subagentMatch[1].toLowerCase()
    const zh = getIntlLocale().startsWith('zh')
    const pair = SUBAGENT_TOOL_LABELS[toolKey]
    const verb = pair ? pair[zh ? 0 : 1] : (zh ? '子 Agent 调度' : 'Subagent')
    const unwrappedArgsRaw = inputRec?.Arguments ?? inputRec?.arguments ?? inputRec?.args
    const subagentRec =
      (typeof unwrappedArgsRaw === 'string'
        ? tryParseJsonRecord(unwrappedArgsRaw)
        : unwrappedArgsRaw && typeof unwrappedArgsRaw === 'object' && !Array.isArray(unwrappedArgsRaw)
          ? (unwrappedArgsRaw as Record<string, unknown>)
          : null) ?? inputRec
    const subagentTarget = (() => {
      const explicitQuestion = readFirstRecordString(subagentRec, ['question'])
      if (explicitQuestion) return explicitQuestion
      const explicitTitle = readFirstRecordString(subagentRec, ['title', 'role', 'engine'])
      if (explicitTitle) {
        const engine = readFirstRecordString(subagentRec, ['engine'])
        const model = readFirstRecordString(subagentRec, ['model'])
        const qualifier = [
          engine && engine !== explicitTitle ? engine : '',
          model && model !== explicitTitle && model.toLowerCase() !== 'inherit' ? model : ''
        ]
          .filter(Boolean)
          .join(' · ')
        return qualifier ? `${explicitTitle} (${qualifier})` : explicitTitle
      }
      const singleId = readFirstRecordString(subagentRec, [
        'subagent_id',
        'subagentId',
        'question_id',
        'questionId',
        'approval_id',
        'approvalId'
      ])
      if (singleId) return singleId
      const ids = subagentRec?.subagent_ids ?? subagentRec?.subagentIds
      if (Array.isArray(ids) && ids.length > 0) {
        const list = ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        if (list.length > 0) {
          return list.length === 1
            ? list[0]!
            : (zh ? `${list.length} 个子 Agent` : `${list.length} subagents`)
        }
      }
      if (argTarget) return argTarget
      const low = unwrapped.toLowerCase()
      if (
        unwrapped &&
        low !== verb.toLowerCase() &&
        !low.includes(toolKey) &&
        !/^(?:mcp[_:/-]|tboat[_:/-]|call_mcp_tool)/.test(low)
      ) {
        return unwrapped
      }
      return ''
    })()
    return {
      verb,
      target: truncateToolTarget(subagentTarget),
      category: 'tool'
    }
  }

  if (
    nameKindLower.includes('read_skill') ||
    nameKindLower.includes('list_skills') ||
    nameKindLower.includes('mcp__tboat') ||
    nameKindLower.includes('mcp_tboat') ||
    nameKindLower.includes('tboat_') ||
    cleanTitle.startsWith('调用团队能力') ||
    cleanTitle.startsWith('读取团队能力') ||
    cleanTitle.startsWith('调用团队 Skill') ||
    cleanLower.startsWith('invoke team skill')
  ) {
    return {
      verb: t('tool.readTeamCapability'),
      target: truncateToolTarget(argTarget || unwrapped),
      category: 'skill'
    }
  }

  // ACP `call_mcp_tool` wrapper (often tagged kind='execute') is NEVER a shell command
  if (isMcpWrapper) {
    const mcpLabel =
      nestedServer && nestedTool
        ? `${nestedServer}:${nestedTool}`
        : nestedTool || (unwrapped && unwrapped.toLowerCase() !== 'call_mcp_tool' ? unwrapped : '')
    const combinedTarget =
      mcpLabel && argTarget ? `${mcpLabel} · ${argTarget}` : argTarget || mcpLabel
    return {
      verb: t('tool.callTool'),
      target: truncateToolTarget(combinedTarget),
      category: 'tool'
    }
  }

  const isShellCmd =
    nameKindLower.includes('command') ||
    nameKindLower.includes('exec') ||
    nameKindLower.includes('bash') ||
    nameKindLower.includes('shell') ||
    nameKindLower.includes('terminal') ||
    cleanTitle.startsWith('执行命令') ||
    cleanTitle.startsWith('运行命令') ||
    cleanLower.startsWith('run command')

  // 2. Simple `cat <file>` shell inspection -> present cleanly as Read File + filename
  if (isShellCmd && /^cat\s+/i.test(unwrapped) && !/[|;&><]/.test(unwrapped)) {
    const fileArg = unwrapped
      .replace(/^cat\s+(?:-[a-zA-Z]+\s+)*/i, '')
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
    return {
      verb: t('tool.readFile'),
      target: truncateToolTarget(fileArg || unwrapped),
      category: 'read'
    }
  }

  // 3. Direct file read / view / list tools
  if (
    !isShellCmd &&
    (nameKindLower.includes('read') ||
      nameKindLower.includes('view') ||
      nameKindLower.includes('list') ||
      cleanTitle.startsWith('读取文件') ||
      cleanTitle.startsWith('查看文件') ||
      cleanLower.startsWith('read file'))
  ) {
    return {
      verb: t('tool.readFile'),
      target: truncateToolTarget(argTarget || unwrapped),
      category: 'read'
    }
  }

  // 4. File edits / patches
  if (
    !isShellCmd &&
    (nameKindLower.includes('edit') ||
      nameKindLower.includes('write') ||
      nameKindLower.includes('patch') ||
      nameKindLower.includes('filechange') ||
      nameKindLower.includes('file_change') ||
      cleanTitle.startsWith('修改文件') ||
      cleanTitle.startsWith('编辑文件') ||
      cleanLower.startsWith('edit file'))
  ) {
    return {
      verb: t('tool.editFile'),
      target: truncateToolTarget(argTarget || unwrapped),
      category: 'edit'
    }
  }

  // 5. Web / search tools (avoid redundant `Search · Web Search` / `检索信息 · 网页搜索`)
  if (
    !isShellCmd &&
    (nameKindLower.includes('search') ||
      nameKindLower.includes('web') ||
      cleanTitle.startsWith('网页搜索') ||
      cleanTitle.startsWith('检索信息') ||
      cleanLower.startsWith('web search') ||
      cleanLower.startsWith('search'))
  ) {
    const isPlainWebSearch =
      cleanLower === 'web search' || cleanTitle === '网页搜索' || cleanTitle === '检索信息'
    const searchTarget = isPlainWebSearch ? argTarget : unwrapped
    return {
      verb:
        nameKindLower.includes('web') || cleanTitle.startsWith('网页搜索') || cleanLower.startsWith('web search')
          ? t('tool.webSearch')
          : t('tool.searchInfo'),
      target: truncateToolTarget(searchTarget),
      category: 'search'
    }
  }

  // 6. Shell / terminal execution (shows unwrapped command directly, e.g. `rg -n ...`)
  if (isShellCmd) {
    return {
      verb: t('tool.runCommand'),
      target: truncateToolTarget(unwrapped),
      category: 'command'
    }
  }

  // 7. Generic MCP tools
  if (nameKindLower.includes('mcp') || cleanTitle.startsWith('调用团队工具')) {
    return {
      verb: t('tool.callTool'),
      target: truncateToolTarget(argTarget ? `${unwrapped} · ${argTarget}` : unwrapped),
      category: 'tool'
    }
  }

  return {
    verb: cleanTitle || name || t('tool.genericAction'),
    target: truncateToolTarget(argTarget),
    category: 'tool'
  }
}

const LOWERCASE_CONTINUATION_LANGS = new Set(['en', 'es', 'fr', 'pt', 'ru', 'it'])

function formatContinuationClause(clause: string): string {
  if (!clause) return clause
  const lang = getIntlLocale().split('-')[0].toLowerCase()
  if (!LOWERCASE_CONTINUATION_LANGS.has(lang)) return clause
  return `${clause.charAt(0).toLocaleLowerCase(getIntlLocale())}${clause.slice(1)}`
}

export function formatToolDuration(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function getKnowledgeMutationKey(item: {
  kind: string
  id: string
  action?: string
  version?: number
  status?: string
}): string {
  return `${item.kind}:${item.id}:${item.action ?? ''}:${item.version ?? ''}:${item.status ?? ''}`
}

export function summarizeToolRun(
  items: ReadonlyArray<Extract<LocalMessageBlock, { type: 'tool_call' }>>,
  live = false
): {
  summary: string
  dominantCategory: ToolActivityCategory
  hasBrowser: boolean
  hasComputer: boolean
  latestLabel: string
} {
  if (items.length === 0) {
    return {
      summary: '',
      dominantCategory: 'tool',
      hasBrowser: false,
      hasComputer: false,
      latestLabel: ''
    }
  }

  const counts = new Map<ToolActivityCategory, number>()
  let hasBrowser = false
  let hasComputer = false
  let latestLabel = ''

  for (const item of items) {
    const info = summarizeToolActivity(item.name, item.title, item.kind, item.input)
    if (info.category === 'browser') hasBrowser = true
    if (info.category === 'computer') hasComputer = true
    if (live && item.status !== 'running') continue
    counts.set(info.category, (counts.get(info.category) ?? 0) + 1)
    latestLabel = info.target || info.verb
  }

  let dominantCategory: ToolActivityCategory = 'tool'
  if (counts.size === 1) {
    dominantCategory = Array.from(counts.keys())[0]!
  } else if (counts.size > 1) {
    let topCount = 0
    for (const count of counts.values()) {
      if (count > topCount) topCount = count
    }
    const tiedCategories: ToolActivityCategory[] = []
    for (const [cat, count] of counts.entries()) {
      if (count === topCount) tiedCategories.push(cat)
    }
    if (tiedCategories.length === 1) {
      dominantCategory = tiedCategories[0]!
    } else if (tiedCategories.length > 1) {
      const tiedSet = new Set(tiedCategories)
      dominantCategory = tiedSet.has('browser')
        ? 'browser'
        : tiedSet.has('computer')
          ? 'computer'
          : tiedSet.has('subagent')
            ? 'subagent'
            : 'tool'
    }
  }

  const mode = live ? 'live' : 'run'
  const rawClauses: string[] = []
  for (const [cat, count] of counts.entries()) {
    const key =
      count === 1
        ? (`chat.tools.${mode}.${cat}One` as const)
        : (`chat.tools.${mode}.${cat}` as const)
    rawClauses.push(count === 1 ? t(key) : t(key, { count }))
  }

  const clauses = rawClauses.map((clause, idx) =>
    idx === 0 ? clause : formatContinuationClause(clause)
  )

  let summary = ''
  if (clauses.length === 0) {
    summary = ''
  } else if (clauses.length === 1) {
    summary = clauses[0]!
  } else if (clauses.length === 2) {
    summary = t('chat.tools.pair', { first: clauses[0]!, second: clauses[1]! })
  } else {
    const head = clauses.slice(0, -1).join(t('chat.listSeparator'))
    summary = t('chat.tools.pair', { first: head, second: clauses[clauses.length - 1]! })
  }

  return { summary, dominantCategory, hasBrowser, hasComputer, latestLabel }
}

export interface PermissionModeMetaItem {
  label: string
  shortLabel: string
  description: string
  tone: string
  dot: string
}

const PERMISSION_MODE_STYLE: Record<PermissionMode, { tone: string; dot: string }> = {
  plan: { tone: 'text-[var(--ink-secondary)]', dot: 'bg-[var(--ink-muted)]' },
  ask: { tone: 'text-[var(--ink-secondary)]', dot: 'bg-amber-500' },
  accept_edits: { tone: 'text-[var(--ink-secondary)]', dot: 'bg-[var(--ink-muted)]' },
  full_auto: { tone: 'text-[var(--ink-secondary)]', dot: 'bg-emerald-500' }
}

export function getPermissionModeMeta(mode: PermissionMode): PermissionModeMetaItem {
  return {
    label: t(`permission.${mode}.label`),
    shortLabel: t(`permission.${mode}.short`),
    description: t(`permission.${mode}.desc`),
    ...PERMISSION_MODE_STYLE[mode]
  }
}

export const PERMISSION_MODE_META: Record<PermissionMode, PermissionModeMetaItem> = {
  get plan() {
    return getPermissionModeMeta('plan')
  },
  get ask() {
    return getPermissionModeMeta('ask')
  },
  get accept_edits() {
    return getPermissionModeMeta('accept_edits')
  },
  get full_auto() {
    return getPermissionModeMeta('full_auto')
  }
}

export const PERMISSION_MODE_ORDER: PermissionMode[] = [
  'plan',
  'ask',
  'accept_edits',
  'full_auto'
]

const EFFORT_BARS: Record<ReasoningEffort, number> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 5
}

export function getEffortMeta(
  effort: ReasoningEffort
): { label: string; bars: number; hint: string } {
  return {
    label: t(`effort.${effort}.label`),
    bars: EFFORT_BARS[effort],
    hint: t(`effort.${effort}.hint`)
  }
}

export const EFFORT_META: Record<
  ReasoningEffort,
  { label: string; bars: number; hint: string }
> = {
  get low() {
    return getEffortMeta('low')
  },
  get medium() {
    return getEffortMeta('medium')
  },
  get high() {
    return getEffortMeta('high')
  },
  get xhigh() {
    return getEffortMeta('xhigh')
  },
  get max() {
    return getEffortMeta('max')
  },
  get ultra() {
    return getEffortMeta('ultra')
  }
}

export function getProjectColors(): Array<{ id: string; label: string }> {
  return [
    { id: '#2563EB', label: t('projectColor.indigo') },
    { id: '#059669', label: t('projectColor.emerald') },
    { id: '#D97706', label: t('projectColor.amber') },
    { id: '#7C3AED', label: t('projectColor.violet') },
    { id: '#E11D48', label: t('projectColor.rose') },
    { id: '#0891B2', label: t('projectColor.cyan') },
    { id: '#475569', label: t('projectColor.slate') }
  ]
}

export function getProjectIcons(): Array<{ id: string; label: string }> {
  return [
    { id: 'folder', label: t('projectIcon.folder') },
    { id: 'briefcase', label: t('projectIcon.briefcase') },
    { id: 'sparkles', label: t('projectIcon.sparkles') },
    { id: 'book', label: t('projectIcon.book') },
    { id: 'code', label: t('projectIcon.code') },
    { id: 'chart', label: t('projectIcon.chart') },
    { id: 'megaphone', label: t('projectIcon.megaphone') },
    { id: 'layers', label: t('projectIcon.layers') },
    { id: 'rocket', label: t('projectIcon.rocket') }
  ]
}

export const PROJECT_COLORS = [
  { id: '#2563EB', get label() { return t('projectColor.indigo') } },
  { id: '#059669', get label() { return t('projectColor.emerald') } },
  { id: '#D97706', get label() { return t('projectColor.amber') } },
  { id: '#7C3AED', get label() { return t('projectColor.violet') } },
  { id: '#E11D48', get label() { return t('projectColor.rose') } },
  { id: '#0891B2', get label() { return t('projectColor.cyan') } },
  { id: '#475569', get label() { return t('projectColor.slate') } }
] as const

export const PROJECT_ICONS = [
  { id: 'folder', get label() { return t('projectIcon.folder') } },
  { id: 'briefcase', get label() { return t('projectIcon.briefcase') } },
  { id: 'sparkles', get label() { return t('projectIcon.sparkles') } },
  { id: 'book', get label() { return t('projectIcon.book') } },
  { id: 'code', get label() { return t('projectIcon.code') } },
  { id: 'chart', get label() { return t('projectIcon.chart') } },
  { id: 'megaphone', get label() { return t('projectIcon.megaphone') } },
  { id: 'layers', get label() { return t('projectIcon.layers') } },
  { id: 'rocket', get label() { return t('projectIcon.rocket') } }
] as const

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return `${Math.round(tokens)}`
}

export function formatDurationMs(ms?: number | null): string {
  if (!ms || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m ${s}s`
}


// Local Git inspection and the generated summary can arrive in either order.
// Retain the bound remote and keep distinct repositories even at the same commit.
export function mergeHandoffGitRefs(current: StageHandoffGitRef[], incoming: StageHandoffGitRef[]) {
  const next = [...current]
  for (const ref of incoming) {
    if (!ref.branch?.trim()) continue
    const i = next.findIndex(r => r.branch === ref.branch && (r.commitSha ?? '') === (ref.commitSha ?? '') &&
      (!r.gitRemote || !ref.gitRemote || r.gitRemote === ref.gitRemote))
    if (i < 0) next.push(ref)
    else if (!next[i]!.gitRemote && ref.gitRemote) next[i] = { ...next[i]!, gitRemote: ref.gitRemote }
  }
  return next
}
