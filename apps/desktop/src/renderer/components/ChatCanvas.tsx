import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SubagentList } from './SubagentList'
import { GoalBar } from './GoalBar'
import { CollapsibleMessageText, MessageToggleContext } from './CollapsibleMessageText'
import { isAtBottom, MessageNavigator } from './MessageNavigator'
import {
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Trash2,
  BarChart3,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Pencil,
  ChevronRight,
  Circle,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileDiff,
  FileText,
  GitFork,
  Image as ImageIcon,
  Kanban,
  Layers,
  ListChecks,
  ListPlus,
  Loader2,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Paperclip,
  Play,
  PlugZap,
  Plus,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Square,
  Users,
  X
} from 'lucide-react'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  ApprovalDecision,
  ExtractedKnowledgeItem,
  GeneratedImageBlock,
  LocalAttachment,
  LocalMessage,
  LocalSession,
  LocalSessionSummary,
  OpenInAppInfo,
  PermissionMode,
  PlanStep,
  Project,
  PromptMentionRef,
  PromptNativeCommandRef,
  PromptSkillRef,
  QueuedMessage,
  ReasoningEffort,
  RespondAskQuestionInput,
  RewindOptions,
  SendMessageInput,
  ServiceTier,
  StageProjectBinding,
  StageProjectSuggestion,
  SwitchSessionConfigPatch,
  TboatSyncedSkillsSummary
} from '../../shared/types'
import {
  deriveMyRequirementPerspective,
  type StageDispatchKind
} from '@tboat/protocol'
import { useI18n, type DesktopTranslationKey } from '../i18n'
import {
  basename,
  copyText,
  extractConclusionMarkdown,
  formatBytes,
  formatDurationMs,
  formatShortTime,
  getKnowledgeMutationKey,
  type ActiveView,
  type Requirement,
  type RequirementConversation,
  type RequirementNotification,
  type RequirementStage,
  type RequirementStageContextResponse
} from '../lib/utils'
import type { FileLinkHandler } from '../../shared/file-link'
import { ChatMediaContext } from './RichMarkdown'
import { isPendingQuestion, QuestionPanel } from './QuestionPanel'
import { WorkflowSuggestions } from './WorkflowSuggestions'
import {
  COMPOSER_SUBMIT_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  COMPOSER_TOOL_CLASS,
  chatWidthClass,
  shouldSubmitComposer,
  useComposerAttachments,
  useComposerHeight,
  CompactionStatus,
  ComposerControls,
  type ComposerPopoverId,
  type ComposerProjectControl
} from './ComposerControls'
import {
  buildDollarMenuItems,
  detectMentionTrigger,
  buildSlashMenuItems,
  DollarMenu,
  getActiveNativeCommands,
  MentionChips,
  MentionMenu,
  appendMention,
  useMentionMenu,
  SlashCommandMenu,
  WORKBENCH_SLASH_COMMANDS,
  type DollarMenuItem,
  type MentionMenuItem,
  type SlashMenuItem
} from './ComposerMenus'
import { isRecognizedSlashCommandInput } from '../lib/composer-slash'
import { AssistantReplyBlocks, AssistantReplyHeader, groupReply } from './AssistantReplyBlocks'
import { InkStage } from './InkStage'
import { ContractChangeBanner } from './ContractChangeBanner'
import { MotionCollapse, MotionModal, PortalPopover, usePresence, useRetainedValue } from './Motion'
import { RewindDialog } from './RewindDialog'
import { PlanReview } from './PlanReview'
import { projectMounts } from '../../shared/requirement-projects'
import { SessionTime } from './SessionTime'
import { getRequirementDerivedStatus } from '../lib/requirement-pipeline'
import {
  MyStageSwitcher,
  MyStatusPill,
  RequirementBoardStatusBadge,
  RequirementSessionStatus,
  RequirementUnread,
  StageActionBar
} from './RequirementFlowPrimitives'
import {
  RequirementInspectorPanel,
  type RequirementInspectorPanelProps
} from './RequirementInspectorPanel'

export interface RestoredComposerPayload {
  nonce: number
  text: string
  attachments?: LocalAttachment[]
}

export type ComposerAppendPayload =
  | { nonce: number; text: string }
  | { nonce: number; sessionId: string | null; mention: PromptMentionRef }
  | { nonce: number; sessionId: string | null; skill: PromptSkillRef }

interface ChatCanvasProps {
  onOpenSchedules: (description?: string) => void
  scrollPositions: Map<string, number>
  jumpMessage?: {sessionId: string; messageId: string} | null
  isMac: boolean
  sidebarCollapsed: boolean
  collapsedHeaderPortalTarget?: HTMLElement | null
  onNavigateView?: (view: ActiveView) => void
  session: LocalSession | null
  sessions: LocalSessionSummary[]
  activeProject: Project | null
  onEditProject: (project: Project) => void
  providers?: AiProviderStatus[]
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  capabilities: Partial<Record<AgentKind, AgentCapabilitiesSnapshot>>
  openInApps: OpenInAppInfo[]
  syncedSkills: TboatSyncedSkillsSummary | null
  settings: AppSettings
  defaultAgentType: AgentKind
  defaultModelId: string | null
  defaultEffort: ReasoningEffort | null
  defaultPermissionMode: PermissionMode
  defaultServiceTier: ServiceTier
  isEnterpriseSpace: boolean
  canMaintainKnowledge?: boolean
  onReviewHost: (host: HTMLDivElement | null) => void
  onInspectFile: (path: string) => void
  onRevealBrowser: () => void
  restoredComposer: RestoredComposerPayload | null
  composerAppend?: ComposerAppendPayload | null
  onConsumeComposerAppend?: () => void
  onConsumeRestoredComposer?: () => void
  onLightboxChange?: (open: boolean) => void
  onFileLink: FileLinkHandler
  onOpenSettingsSkills: () => void
  onOpenSettingsProviders?: (kind?: AgentKind) => void
  onUpdateSession: (patch: {
    title?: string
    projectId?: string | null
    workspacePath?: string | null
    additionalDirectories?: string[]
    draftText?: string
  }, expectedId?: string) => Promise<void>
  onSwitchConfig: (patch: SwitchSessionConfigPatch) => Promise<void>
  onRefreshCatalog: () => Promise<void>
  onSendMessage: (input: SendMessageInput) => Promise<boolean | void>
  onEnqueueMessage: (input: SendMessageInput) => Promise<boolean>
  onRemoveQueuedMessage: (queueId: string) => Promise<void>
  onInterruptAndSendQueued: (item: QueuedMessage) => Promise<void>
  onAbortTurn: () => Promise<void>
  onRespondApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    targetSessionId?: string
  ) => Promise<void>
  onRespondAskQuestion: (
    questionId: string,
    input: RespondAskQuestionInput,
    targetSessionId?: string
  ) => Promise<void>
  subagentSessionsById?: Record<string, LocalSession>
  onInspectSubagent?: (subagentId: string, messageId: string) => void
  onCancelSubagent?: (subagentId: string, parentSessionId?: string) => Promise<void>
  onReplySubagentQuestion?: (
    questionId: string,
    answer: string,
    parentSessionId?: string
  ) => Promise<boolean | void>
  onNewChat: () => Promise<void>
  onForkSession: (upToMessageId?: string) => Promise<void>
  onPeerTask: (source: LocalSession) => void
  onSelectPeer: (id: string) => void
  onRewindSession: (messageId: string, options: RewindOptions) => Promise<boolean>
  onCompactSession: () => Promise<void>
  onSkipAutoCompact?: () => Promise<void>
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
  onExportMarkdown: () => Promise<void>
  onOpenEnterpriseModal: () => void
  // Requirement Execution Canvas & Promote to Requirement
  activeRequirement?: Requirement | null
  activeRequirementStage?: RequirementStage | null
  requirementStageContext?: RequirementStageContextResponse | null
  pendingChangeNotifications?: RequirementNotification[]
  requirementConversations?: RequirementConversation[]
  currentUserId?: string | null
  localProjects?: Project[]
  stageBinding?: StageProjectBinding
  stageProjectSuggestion?: StageProjectSuggestion | null
  onAcceptStageProjectSuggestion?: (projectId: string) => void | Promise<void>
  ensuringWorktree?: boolean
  startingStageId?: string | null
  onFocusOwnStage?: (stageId: string) => void
  onContinueOwnStage?: (stageId: string) => void
  onWorkflowSuggestionApplied?: (next: Requirement, continuedToStageId?: string) => void
  onOpenSuggestionTarget?: (stageId: string, text: string) => Promise<void>
  onStartRequirementStage?: (stageId: string) => Promise<void>
  onBlockRequirementStage?: (stageId: string, reason?: string) => Promise<void>
  onUnblockRequirementStage?: (stageId: string) => Promise<void>
  onReopenRequirementStage?: (stageId: string) => Promise<void>
  onSkipRequirementStage?: (stageId: string) => Promise<void>
  onRestoreRequirementStage?: (stageId: string) => Promise<void>
  onCancelRequirement?: (reason?: string) => Promise<void>
  onReopenRequirement?: () => Promise<void>
  onSelectRequirementTab?: (sessionId: string) => void
  onCreateRequirementTab?: () => Promise<void>
  onRenameRequirementTab?: (sessionId: string, title: string) => Promise<void>
  onDeleteRequirementTab?: (sessionId: string) => Promise<void>
  onBindStageLocalProjects?: (projectIds: string[]) => Promise<void>
  onRematchLocalProject?: () => Promise<void>
  onCreateLocalProject?: () => void
  onWorktreeCleaned?: (worktreePath: string) => Promise<void>
  onOpenHandoffModal?: (stageId?: string) => void
  onOpenDispatchModal?: (kind: StageDispatchKind, stageId?: string) => void
  onIgnoreContractChange?: (notification: RequirementNotification) => Promise<void>
  onPromoteToRequirement?: () => void
  requirementInspector?: RequirementInspectorPanelProps | null
  requirementDrawerOpen?: boolean
  onRequirementDrawerOpenChange?: (open: boolean) => void
  // Mandatory Requirement Group Chat Tab & Context Sync (Req #1, #3, #4)
  activeReqTabKind?: 'group_chat' | 'session'
  onSelectRequirementGroupChatTab?: (highlightMessageId?: string | null) => void
  unreadRepliesBySessionId?: Record<string, number>
  requirementGroupHasMentionAlert?: boolean
  requirementGroupChatPane?: React.ReactNode
}

const STARTER_PROMPT_SPECS: Array<{
  id: string
  titleKey: DesktopTranslationKey
  subtitleKey: DesktopTranslationKey
  promptKey: DesktopTranslationKey
  icon: React.ComponentType<{ className?: string }>
}> = [
  {
    id: 'weeklyReport',
    titleKey: 'chat.starter.weeklyReport.title',
    subtitleKey: 'chat.starter.weeklyReport.subtitle',
    promptKey: 'chat.starter.weeklyReport.prompt',
    icon: FileText
  },
  {
    id: 'prd',
    titleKey: 'chat.starter.prd.title',
    subtitleKey: 'chat.starter.prd.subtitle',
    promptKey: 'chat.starter.prd.prompt',
    icon: ListChecks
  },
  {
    id: 'data',
    titleKey: 'chat.starter.data.title',
    subtitleKey: 'chat.starter.data.subtitle',
    promptKey: 'chat.starter.data.prompt',
    icon: BarChart3
  },
  {
    id: 'code',
    titleKey: 'chat.starter.code.title',
    subtitleKey: 'chat.starter.code.subtitle',
    promptKey: 'chat.starter.code.prompt',
    icon: Code2
  }
]

// ─── Smart Trigger Detection (/, $, @ with CJK awareness & email safety!) ───

interface ActiveTrigger {
  kind: 'slash' | 'dollar' | 'mention'
  startIndex: number
  endIndex: number
  query: string
}

function detectComposerTrigger(
  value: string,
  caret: number,
  agentType: AgentKind
): ActiveTrigger | null {
  const before = value.slice(0, caret)

  // 1. Slash `/`: start of text, whitespace, or CJK/ASCII punctuation
  const slashMatch = /(?:^|[，。！？；：、（）【】\s])(\/[^\s/]*)$/.exec(before)
  if (slashMatch) {
    const token = slashMatch[1]
    return {
      kind: 'slash',
      startIndex: caret - token.length,
      endIndex: caret,
      query: token.slice(1)
    }
  }

  // 2. Dollar `$`: on Codex, opens Codex Skills & Plugins picker
  if (agentType === 'codex') {
    const dollarMatch = /(?:^|[，。！？；：、（）【】\s])(\$[^\s$]*)$/.exec(before)
    if (dollarMatch) {
      const token = dollarMatch[1]
      return {
        kind: 'dollar',
        startIndex: caret - token.length,
        endIndex: caret,
        query: token.slice(1)
      }
    }
  }

  return detectMentionTrigger(before)
}

// ─── Sub-Components ─────────────────────────────────────────────────────────

function PlanCard({ steps, onReview }: { steps: PlanStep[]; onReview: () => void }): React.JSX.Element {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(true)
  const completedCount = steps.filter((s) => s.status === 'completed').length
  const hasRunning = steps.some((s) => s.status === 'in_progress')
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0

  return (
    <div className="animate-fade-up border-b border-[var(--border-hairline)] px-6 py-2">
      <div className="mx-auto max-w-[780px] overflow-hidden rounded-md">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-caption transition-colors hover:bg-[var(--bg-hover)]"
        >
          <div className="flex items-center gap-2">
            {hasRunning ? (
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin text-[var(--accent-ink)]" />
            ) : (
              <ListChecks strokeWidth={1.5} className="size-3.5 text-[var(--accent-ink)]" />
            )}
            <span className="font-medium text-[var(--ink-primary)]">{t('chat.plan.title')}</span>
            <span className="font-mono text-micro tabular-nums text-[var(--ink-muted)]">
              {completedCount}/{steps.length}
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <div className="hidden h-1 w-20 overflow-hidden rounded-full bg-[var(--bg-subtle)] sm:block">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
                style={{ width: `${pct}%` }}
              />
            </div>
            <ChevronRight strokeWidth={1.5}
              className={`size-3.5 text-[var(--ink-muted)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                expanded ? 'rotate-90' : ''
              }`}
            />
          </div>
        </button>

        <MotionCollapse open={expanded}>
          <div className="max-h-[24vh] space-y-1 overflow-auto px-3.5 pb-2">
            {steps.map((step) => (
              <div key={step.id} className="flex items-start gap-2 text-caption">
                {step.status === 'completed' ? (
                  <CheckCircle2 strokeWidth={1.5} className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-emerald-500" />
                ) : step.status === 'in_progress' ? (
                  <Loader2 strokeWidth={1.5} className="mt-0.5 size-3.5 shrink-0 animate-spin text-[var(--accent-ink)]" />
                ) : (
                  <Circle strokeWidth={1.5} className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]/50" />
                )}
                <span
                  className={`leading-relaxed transition-colors ${
                    step.status === 'completed'
                      ? 'text-[var(--ink-muted)] line-through'
                      : step.status === 'in_progress'
                        ? 'font-medium text-[var(--ink-primary)]'
                        : 'text-[var(--ink-secondary)]'
                  }`}
                >
                  {step.content}
                </span>
              </div>
            ))}
            <button type="button" onClick={onReview} className="rounded-md px-2 py-1 text-caption font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-soft)]">
              {locale.startsWith('zh') ? '评审计划' : 'Review plan'}
            </button>
          </div>
        </MotionCollapse>
      </div>
    </div>
  )
}

function extractMessageMarkdown(msg: LocalMessage): string {
  if (msg.role === 'user') return msg.text || ''
  return extractConclusionMarkdown(msg.blocks)
}

function CompactSystemNotice({
  msg,
  onUndoExtractedKnowledge,
  onViewExtractedKnowledge,
  canUndoExtractedKnowledge,
  undoneKnowledgeKeys
}: {
  msg: LocalMessage
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
}): React.JSX.Element {
  const { locale } = useI18n()
  const zh = locale.startsWith('zh')
  const items = msg.extractedItems ?? []
  const [expanded, setExpanded] = useState(false)
  const [undoneIds, setUndoneIds] = useState<Record<string, boolean>>({})
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})

  if (items.length === 0) {
    return (
      <div className="animate-fade-up flex justify-center">
        <span className="py-1 text-center text-caption text-[var(--ink-muted)]">
          {msg.text}
          {msg.durationMs ? (
            <span className="ml-2 tabular-nums">{formatDurationMs(msg.durationMs)}</span>
          ) : null}
        </span>
      </div>
    )
  }

  const isItemUndone = (item: ExtractedKnowledgeItem): boolean => {
    const key = getKnowledgeMutationKey(item)
    return Boolean(item.undone || undoneIds[key] || undoneKnowledgeKeys?.[key])
  }
  const isItemUndoable = (item: ExtractedKnowledgeItem): boolean =>
    item.undoable !== false && (!canUndoExtractedKnowledge || canUndoExtractedKnowledge(item))

  const remaining = items.filter((item) => isItemUndoable(item) && !isItemUndone(item))

  const undoOne = async (item: ExtractedKnowledgeItem) => {
    if (!onUndoExtractedKnowledge) return
    const key = getKnowledgeMutationKey(item)
    setBusyIds((prev) => ({ ...prev, [key]: true }))
    try {
      const ok = await onUndoExtractedKnowledge(item)
      if (ok) {
        setUndoneIds((prev) => ({ ...prev, [key]: true }))
      }
    } finally {
      setBusyIds((prev) => ({ ...prev, [key]: false }))
    }
  }

  const undoAll = async () => {
    for (const item of remaining) {
      await undoOne(item)
    }
  }

  return (
    <div className="animate-fade-up flex flex-col items-center gap-1.5 py-1">
      <div className="inline-flex flex-wrap items-center justify-center gap-2 text-caption text-[var(--ink-muted)]">
        <span>
          {msg.text}
          {msg.durationMs ? (
            <span className="ml-2 tabular-nums">{formatDurationMs(msg.durationMs)}</span>
          ) : null}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="studio-press rounded px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          {expanded ? (zh ? '收起' : 'Hide') : zh ? '查看' : 'View'}
        </button>
        {onUndoExtractedKnowledge && items.some((item) => isItemUndoable(item)) ? (
          remaining.length > 0 ? (
            <button
              type="button"
              onClick={() => void (remaining.length === 1 ? undoOne(remaining[0]) : undoAll())}
              className="studio-press rounded px-1.5 py-0.5 text-micro font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500"
            >
              {zh ? '撤销' : 'Undo'}
            </button>
          ) : (
            <span className="text-micro text-[var(--ink-muted)]">{zh ? '已撤销' : 'Undone'}</span>
          )
        ) : null}
      </div>

      {expanded ? (
        <div className="studio-inset w-full max-w-md divide-y divide-[var(--border-hairline)] overflow-hidden text-caption">
          {items.map((item, idx) => {
            const key = getKnowledgeMutationKey(item)
            const isUndone = isItemUndone(item)
            const isBusy = Boolean(busyIds[key])
            return (
              <div key={`${key}:${idx}`} className="flex items-center justify-between gap-2 px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro text-[var(--ink-secondary)]">
                    {item.kind === 'skill' ? 'Skill' : zh ? '记忆' : 'Memory'}
                  </span>
                  {item.scope === 'project' && item.projectName ? (
                    <span
                      title={item.projectName}
                      className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro text-[var(--ink-muted)]"
                    >
                      {item.projectName}
                    </span>
                  ) : null}
                  <span
                    className={`truncate ${
                      isUndone ? 'line-through text-[var(--ink-muted)]' : 'text-[var(--ink-primary)]'
                    }`}
                    title={item.title}
                  >
                    {item.title}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1 text-micro">
                  {onViewExtractedKnowledge && !isUndone ? (
                    <button
                      type="button"
                      onClick={() => onViewExtractedKnowledge(item)}
                      className="studio-press rounded px-1.5 py-0.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    >
                      {zh ? '查看' : 'View'}
                    </button>
                  ) : null}
                  {onUndoExtractedKnowledge && isItemUndoable(item) ? (
                    isUndone ? (
                      <span className="px-1 text-[var(--ink-muted)]">{zh ? '已撤销' : 'Undone'}</span>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void undoOne(item)}
                        className="studio-press rounded px-1.5 py-0.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-rose-500 disabled:opacity-40"
                      >
                        {zh ? '撤销' : 'Undo'}
                      </button>
                    )
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

type LightboxImage = LocalAttachment & { generatedSessionId?: string }

function SaveImageButton({ sessionId, filePath, overlay = false }: {
  sessionId: string
  filePath: string
  overlay?: boolean
}) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const label = t(failed ? 'chat.image.saveFailed' : 'chat.image.saveAs')
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={overlay
        ? `absolute right-3 top-3 flex items-center gap-1.5 rounded-full bg-black/60 p-2 text-caption text-white transition-opacity hover:bg-black/75 ${failed ? '' : 'opacity-0 group-hover/image:opacity-100 focus-visible:opacity-100'}`
        : 'studio-press inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'}
      onClick={async () => {
        setFailed(false)
        try {
          await window.tboat.agent.saveGeneratedImage(sessionId, filePath)
        } catch {
          setFailed(true)
        }
      }}
    >
      <Download strokeWidth={1.5} className={overlay ? 'size-4' : 'size-3'} />
      {(!overlay || failed) && label}
    </button>
  )
}

function GeneratedImage({ sessionId, block, onViewImage }: {
  sessionId: string
  block: Pick<GeneratedImageBlock, 'path' | 'status'>
  onViewImage: (image: LightboxImage) => void
}) {
  const { t } = useI18n()
  const [image, setImage] = useState<LocalAttachment | null>()
  useEffect(() => {
    if (block.status !== 'completed') return
    if (!block.path) { setImage(null); return }
    let active = true
    void window.tboat.agent.previewGeneratedImage(sessionId, block.path).then(
      result => { if (active) setImage(result) },
      () => { if (active) setImage(null) }
    )
    return () => { active = false }
  }, [sessionId, block.path, block.status])

  if (block.status === 'failed' || image === null) {
    return (
      <span role="status" className="flex items-center gap-2 py-2 text-caption text-[var(--ink-muted)]">
        <ImageIcon className="size-4" />
        {t(block.status === 'failed' ? 'chat.image.failed' : 'chat.lightbox.cannotPreview')}
      </span>
    )
  }
  if (!image) {
    return (
      <span role="status" className="flex items-center gap-2 py-2 text-caption text-[var(--ink-secondary)]">
        <Loader2 className="size-4 animate-spin" />
        <span className="tboat-shimmer-text">{t(block.status === 'running' ? 'chat.image.generating' : 'inspector.files.loadingPreview')}</span>
      </span>
    )
  }
  return (
    <span className="group/image relative block w-fit max-w-full py-1">
      <button
        type="button"
        className="block max-w-full cursor-zoom-in overflow-hidden rounded-2xl"
        title={t('chat.chip.previewImage')}
        onClick={() => onViewImage({ ...image, generatedSessionId: sessionId })}
      >
        <img src={image.previewDataUrl} alt={t('chat.image.generated')} onError={() => setImage(null)}
          className="block max-h-[420px] max-w-full object-contain" />
      </button>
      <SaveImageButton sessionId={sessionId} filePath={image.path} overlay />
    </span>
  )
}

function promptPreview(msg: LocalMessage): string {
  const command = msg.nativeCommand?.name || msg.skills?.[0]?.slug
  return msg.text?.trim().slice(0, 160) || msg.attachments?.[0]?.name ||
    (command ? `/${command}` : msg.mentions?.[0]?.label ?? '')
}

function UserMessageContent({ msg, onViewImage }: {
  msg: LocalMessage
  onViewImage: (image: LocalAttachment) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {(msg.nativeCommand ||
        (msg.skills && msg.skills.length > 0) ||
        (msg.mentions && msg.mentions.length > 0) ||
        (msg.attachments && msg.attachments.length > 0)) && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {msg.nativeCommand && (
            <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-0.5 font-mono text-micro font-medium text-[var(--accent-fg)]">
              /{msg.nativeCommand.name}
            </span>
          )}
          {(msg.skills || []).map((sk) => (
            <span
              key={`sk-${sk.slug}`}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-micro font-medium text-[var(--ink-primary)]"
            >
              /{sk.slug}
            </span>
          ))}
          {(msg.mentions || []).map((m) => (
            <span
              key={`mt-${m.kind}-${m.id}`}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-micro text-[var(--ink-secondary)]"
            >
              @{m.label}
            </span>
          ))}
          {(msg.attachments || []).map((att) =>
            att.kind === 'image' && att.previewDataUrl ? (
              <button
                key={att.id}
                type="button"
                onClick={() => onViewImage(att)}
                className="overflow-hidden rounded-lg border border-[var(--border-hairline)] transition hover:opacity-90"
                title={t('chat.message.viewImage', { name: att.name })}
              >
                <img
                  src={att.previewDataUrl}
                  alt={att.name}
                  className="h-14 w-20 object-cover"
                />
              </button>
            ) : (
              <span
                key={att.id}
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--bg-subtle)] px-2 py-1 text-caption text-[var(--ink-secondary)]"
              >
                {att.kind === 'image' ? (
                  <ImageIcon strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                ) : (
                  <FileText strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                )}
                <span className="max-w-[160px] truncate">{att.name}</span>
              </span>
            )
          )}
        </div>
      )}

      {msg.text ? (
        <div className="chat-question rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-2.5 text-body leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
          {msg.automated ? msg.text : <CollapsibleMessageText>{msg.text}</CollapsibleMessageText>}
        </div>
      ) : null}
    </>
  )
}

function MessageTimeline({
  sessionId, scrollPositions, autoScroll, jumpMessage, widthClass, messages, children
}: Pick<ChatCanvasProps, 'scrollPositions' | 'jumpMessage'> & {
  sessionId: string
  autoScroll: boolean
  widthClass: string
  messages: LocalMessage[]
  children: React.ReactNode
}): React.JSX.Element {
  const listRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followBottom = useRef(false)
  const syncFollowBottom = useCallback(() => {
    followBottom.current = isAtBottom(listRef.current!)
  }, [])

  useLayoutEffect(() => {
    const list = listRef.current!
    // First visits and sessions left following the latest message open at the bottom.
    list.scrollTop = scrollPositions.get(sessionId) ?? list.scrollHeight
    followBottom.current = isAtBottom(list)

    const observer = autoScroll ? new ResizeObserver(() => {
      if (followBottom.current) list.scrollTop = list.scrollHeight
    }) : null
    observer?.observe(list)
    observer?.observe(contentRef.current!)

    return () => {
      observer?.disconnect()
      if (autoScroll && isAtBottom(list)) scrollPositions.delete(sessionId)
      else scrollPositions.set(sessionId, list.scrollTop)
    }
  }, [sessionId, scrollPositions, autoScroll])

  useLayoutEffect(() => {
    if (jumpMessage?.sessionId !== sessionId) return
    const el = document.getElementById('turn-' + jumpMessage.messageId)
    if (!el) return
    el.scrollIntoView({ behavior: 'instant', block: 'center' })
    followBottom.current = isAtBottom(listRef.current!)
    el.animate([{ backgroundColor: 'var(--bg-hover)' }, { backgroundColor: 'transparent' }], { duration: 2400 })
  }, [jumpMessage, sessionId])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-y-auto pr-6 pl-11"
        onScroll={syncFollowBottom}
      >
        <div ref={contentRef} className={`mx-auto flex flex-col gap-[var(--msg-stack-gap)] py-[var(--chat-pad-y)] ${widthClass}`}>
          <MessageToggleContext.Provider value={syncFollowBottom}>
            {children}
          </MessageToggleContext.Provider>
          <div className="h-4" />
        </div>
      </div>
      <MessageNavigator streamRef={listRef} messages={messages} />
    </div>
  )
}

export function ChatCanvas({
  isMac,
  sidebarCollapsed,
  collapsedHeaderPortalTarget = null,
  onNavigateView,
  session,
  sessions,
  activeProject,
  onEditProject,
  providers = [],
  modelCatalog,
  capabilities,
  openInApps,
  syncedSkills,
  settings,
  defaultAgentType,
  defaultModelId,
  defaultEffort,
  defaultPermissionMode,
  defaultServiceTier,
  isEnterpriseSpace,
  canMaintainKnowledge,
  onReviewHost,
  onInspectFile,
  onRevealBrowser,
  restoredComposer,
  composerAppend,
  onConsumeComposerAppend,
  onConsumeRestoredComposer,
  onLightboxChange,
  onFileLink,
  onOpenSettingsSkills,
  onOpenSettingsProviders,
  onUpdateSession,
  onSwitchConfig,
  onRefreshCatalog,
  scrollPositions,
  jumpMessage,
  onOpenSchedules,
  onSendMessage,
  onEnqueueMessage,
  onRemoveQueuedMessage,
  onInterruptAndSendQueued,
  onAbortTurn,
  onRespondApproval,
  onRespondAskQuestion,
  subagentSessionsById,
  onInspectSubagent,
  onCancelSubagent,
  onReplySubagentQuestion,
  onNewChat,
  onForkSession,
  onPeerTask,
  onSelectPeer,
  onRewindSession,
  onCompactSession,
  onSkipAutoCompact,
  onUndoExtractedKnowledge,
  onViewExtractedKnowledge,
  canUndoExtractedKnowledge,
  undoneKnowledgeKeys,
  onExportMarkdown,
  onOpenEnterpriseModal,
  activeRequirement = null,
  activeRequirementStage = null,
  requirementStageContext = null,
  pendingChangeNotifications = [],
  requirementConversations = [],
  currentUserId = null,
  localProjects = [],
  stageBinding,
  stageProjectSuggestion = null,
  onAcceptStageProjectSuggestion,
  ensuringWorktree = false,
  startingStageId = null,
  onFocusOwnStage,
  onContinueOwnStage,
  onWorkflowSuggestionApplied,
  onOpenSuggestionTarget,
  onStartRequirementStage,
  onBlockRequirementStage,
  onUnblockRequirementStage,
  onReopenRequirementStage,
  onSkipRequirementStage,
  onRestoreRequirementStage,
  onCancelRequirement,
  onReopenRequirement,
  onSelectRequirementTab,
  onCreateRequirementTab,
  onRenameRequirementTab,
  onDeleteRequirementTab,
  onBindStageLocalProjects,
  onRematchLocalProject,
  onCreateLocalProject,
  onWorktreeCleaned,
  onOpenHandoffModal,
  onOpenDispatchModal,
  onIgnoreContractChange,
  onPromoteToRequirement,
  requirementInspector = null,
  requirementDrawerOpen = false,
  onRequirementDrawerOpenChange,
  activeReqTabKind = 'session',
  onSelectRequirementGroupChatTab,
  unreadRepliesBySessionId,
  requirementGroupHasMentionAlert = false,
  requirementGroupChatPane = null
}: ChatCanvasProps): React.JSX.Element {
  const { locale, t } = useI18n()
  const [input, setInput] = useState('')
  const knowledgeDomain = session?.knowledgeDomain ?? null
  const { attachments, setAttachments, handlePickFiles, handlePaste, handleDrop } = useComposerAttachments()
  const [selectedSkills, setSelectedSkills] = useState<PromptSkillRef[]>([])
  const [selectedMentions, setSelectedMentions] = useState<PromptMentionRef[]>([])
  const [activeNativeCommand, setActiveNativeCommand] = useState<PromptNativeCommandRef | null>(
    null
  )
  const [dragActive, setDragActive] = useState(false)
  const [launchpadScrollP, setLaunchpadScrollP] = useState(0)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false)
  const [editingReqTabId, setEditingReqTabId] = useState<string | null>(null)
  const [reqTabDraftTitle, setReqTabDraftTitle] = useState('')
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null)
  const [rewindTarget, setRewindTarget] = useState<{ sessionId: string; msg: LocalMessage } | null>(null)
  const [reviewPlan, setReviewPlan] = useState<{ sessionId: string; steps: PlanStep[]; proposal?: string } | null>(null)
  const [composerPopover, setComposerPopover] = useState<ComposerPopoverId>(null)

  // Slash / Dollar / Mention autocomplete state
  const [trigger, setTrigger] = useState<ActiveTrigger | null>(null)
  const [menuIndex, setMenuIndex] = useState(0)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composerDockRef = useRef<HTMLDivElement | null>(null)
  const actionsBtnRef = useRef<HTMLButtonElement | null>(null)
  const lastSessionIdRef = useRef<string | null>(null)
  const draftSaveTimerRef = useRef<number | null>(null)

  const messages = session?.messages ?? []
  // Asynchronous questions can outlive the turn that asked them.
  const pendingQuestions = useMemo(
    () => messages.flatMap(message => message.blocks.filter(isPendingQuestion)),
    [messages]
  )
  const isRunning = session?.status === 'running'
  const backgroundTasks = isRunning ? session.backgroundTaskCount ?? 0 : 0
  const isCompacting = Boolean(session?.compactionStartedAt && !session?.compactionAuto)
  const isWaitingApproval = session?.status === 'waiting_approval'
  const foregroundBusy = (isRunning && !backgroundTasks) || isWaitingApproval
  const activeAgent: AgentKind = session?.agentType ?? defaultAgentType
  const activeModelId = session ? session.modelId : defaultModelId
  const activeEffort = session ? session.reasoningEffort : defaultEffort
  const activeTier: ServiceTier = session?.serviceTier ?? defaultServiceTier
  const activePerm: PermissionMode = session?.permissionMode ?? defaultPermissionMode
  const workspacePath = session?.workspacePath ?? activeProject?.folderPath ?? null
  const planSteps = session?.planSteps ?? []
  const queuedMessages = session?.queuedMessages ?? []
  const activeCapability = capabilities[activeAgent] ?? null
  const canManageFolders = !isRunning && !isWaitingApproval && queuedMessages.length === 0
  const canSwitchProject = messages.length === 0 && canManageFolders && !session?.personalWorktree
  const canAttachFolders = !activeRequirement && !session?.requirementId && canManageFolders && !!session?.workspacePath &&
    !session.groupSessionId && session.sessionRole !== 'requirement_bot'
  // Keep the current project visible while changes to the workspace are locked.
  const showProjectControl = (!activeRequirement || activeReqTabKind === 'session') &&
    (Boolean(activeRequirement) || canSwitchProject || Boolean(activeProject || workspacePath))

  const availableOpenIn = useMemo(() => {
    const avail = openInApps.filter((a) => a.available)
    const prefId = settings.defaultOpenInAppId
    if (!prefId || prefId === 'auto') return avail
    const idx = avail.findIndex((a) => a.id === prefId)
    if (idx <= 0) return avail
    return [avail[idx], ...avail.slice(0, idx), ...avail.slice(idx + 1)]
  }, [openInApps, settings.defaultOpenInAppId])

  const chatMaxWidthClass = chatWidthClass(settings.chatWidth)

  // Explicit Skill references belong to the agent and workspace that offered them.
  const skillScope = useRef({ activeAgent, workspacePath, spaceKey: session?.spaceKey })
  useEffect(() => {
    const previous = skillScope.current
    if (previous.activeAgent === activeAgent && previous.workspacePath === workspacePath &&
      previous.spaceKey === session?.spaceKey) return
    skillScope.current = { activeAgent, workspacePath, spaceKey: session?.spaceKey }
    if (activeAgent !== 'codex') setTrigger((prev) => prev?.kind === 'dollar' ? null : prev)
    setSelectedSkills([])
    setSelectedMentions((prev) => prev.filter((m) => m.kind !== 'skill'))
    setActiveNativeCommand((prev) =>
      prev?.agentType === activeAgent && prev.kind !== 'skill' ? prev : null
    )
  }, [activeAgent, workspacePath, session?.spaceKey])

  useEffect(() => {
    if (!showProjectControl && composerPopover === 'project') {
      setComposerPopover(null)
    }
  }, [showProjectControl, composerPopover])

  const commitReqTabRename = () => {
    const trimmed = reqTabDraftTitle.trim()
    if (editingReqTabId && trimmed) {
      const unchanged = requirementConversations.some(tab =>
        'id' in tab && tab.id === editingReqTabId && tab.title === trimmed)
      if (!unchanged) {
        void onRenameRequirementTab?.(editingReqTabId, trimmed)
      }
    }
    setEditingReqTabId(null)
    setReqTabDraftTitle('')
  }

  const cancelDraftPersist = useCallback(() => {
    if (draftSaveTimerRef.current) {
      window.clearTimeout(draftSaveTimerRef.current)
      draftSaveTimerRef.current = null
    }
  }, [])

  // Restore draftText when switching sessions
  useEffect(() => {
    const sid = session?.id ?? null
    if (sid !== lastSessionIdRef.current) {
      cancelDraftPersist()
      lastSessionIdRef.current = sid
      setReviewPlan(null)
      setRewindTarget(null)
      setInput(session?.draftText || '')
      setAttachments([])
      setSelectedSkills([])
      setSelectedMentions([])
      setActiveNativeCommand(null)
      setTrigger(null)
    }
  }, [session?.id, session?.draftText, cancelDraftPersist])

  const lastAppliedAppendNonceRef = useRef<number | null>(null)
  const lastAppliedRestoreNonceRef = useRef<number | null>(null)
  const cancelDraftPersistRef = useRef(cancelDraftPersist)
  cancelDraftPersistRef.current = cancelDraftPersist
  const onConsumeComposerAppendRef = useRef(onConsumeComposerAppend)
  onConsumeComposerAppendRef.current = onConsumeComposerAppend
  const onConsumeRestoredComposerRef = useRef(onConsumeRestoredComposer)
  onConsumeRestoredComposerRef.current = onConsumeRestoredComposer

  // Apply external Rewind restored prompt (strictly once per nonce)
  useEffect(() => {
    if (!restoredComposer) return
    if (restoredComposer.nonce === lastAppliedRestoreNonceRef.current) return
    lastAppliedRestoreNonceRef.current = restoredComposer.nonce
    cancelDraftPersistRef.current()
    setInput(restoredComposer.text)
    if (restoredComposer.attachments?.length) {
      setAttachments(restoredComposer.attachments)
    }
    onConsumeRestoredComposerRef.current?.()
    window.setTimeout(() => textareaRef.current?.focus(), 30)
  }, [restoredComposer])

  // Debounced draftText persistence
  const scheduleDraftPersist = useCallback(
    (nextText: string) => {
      if (!session?.id) return
      cancelDraftPersist()
      draftSaveTimerRef.current = window.setTimeout(() => {
        draftSaveTimerRef.current = null
        void onUpdateSession({ draftText: nextText })
      }, 360)
    },
    [session?.id, onUpdateSession, cancelDraftPersist]
  )
  const scheduleDraftPersistRef = useRef(scheduleDraftPersist)
  scheduleDraftPersistRef.current = scheduleDraftPersist

  useEffect(() => {
    return () => {
      cancelDraftPersist()
    }
  }, [cancelDraftPersist])

  const appendToDraft = useCallback((appendText: string, images?: LocalAttachment[]) => {
    if (images?.length) {
      setAttachments(prev => [...prev, ...images.filter(img => !prev.some(att => att.path === img.path))])
    }
    setInput((prev) => {
      const trimmed = prev.trimEnd()
      const next = trimmed ? `${trimmed}\n\n${appendText}` : appendText
      scheduleDraftPersistRef.current(next)
      return next
    })
    window.setTimeout(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        el.selectionStart = el.selectionEnd = el.value.length
      }
    }, 30)
  }, [])

  // Append external snippet (e.g. grabbed browser element or quoted message) strictly once per nonce
  useEffect(() => {
    if (!composerAppend) return
    if (composerAppend.nonce === lastAppliedAppendNonceRef.current) return
    lastAppliedAppendNonceRef.current = composerAppend.nonce
    if ('text' in composerAppend) {
      if (composerAppend.text) appendToDraft(composerAppend.text)
    } else if (isEnterpriseSpace && composerAppend.sessionId === (session?.id ?? null)) {
      if ('mention' in composerAppend) {
        const { mention } = composerAppend
        setSelectedMentions(prev => [...prev.filter(m => m.kind !== mention.kind || m.id !== mention.id), mention])
      } else {
        const { skill } = composerAppend
        setSelectedSkills(prev => [...prev.filter(s => s.slug !== skill.slug), skill])
      }
      setTrigger(null)
      textareaRef.current?.focus()
    }
    onConsumeComposerAppendRef.current?.()
  }, [composerAppend, appendToDraft, isEnterpriseSpace, session?.id])

  // Notify shell when any ChatCanvas modal/backdrop/popover is open so native WebContentsView hides cleanly
  useEffect(() => {
    onLightboxChange?.(Boolean(lightboxImage || actionsMenuOpen || composerPopover))
    return () => {
      onLightboxChange?.(false)
    }
  }, [lightboxImage, actionsMenuOpen, composerPopover, onLightboxChange])

  useComposerHeight(textareaRef, input)

  const slashItems = useMemo(
    () =>
      trigger?.kind === 'slash'
        ? buildSlashMenuItems(trigger.query, activeAgent, activeCapability, isEnterpriseSpace)
        : [],
    [trigger, activeAgent, activeCapability, isEnterpriseSpace, locale]
  )

  const dollarItems = useMemo(
    () =>
      trigger?.kind === 'dollar' && activeAgent === 'codex'
        ? buildDollarMenuItems(trigger.query, activeCapability)
        : [],
    [trigger, activeAgent, activeCapability, locale]
  )

  const mentionMenu = useMentionMenu({
    query: trigger?.kind === 'mention' ? trigger.query : null,
    agentType: activeAgent,
    capability: activeCapability,
    workspacePath,
    sessions,
    currentSessionId: session?.id ?? null
  })
  const { items: mentionItems, category: mentionCategory } = mentionMenu

  useEffect(() => {
    setMenuIndex(0)
  }, [trigger?.kind, trigger?.query, mentionCategory])

  // Close Lightbox & header popovers on Esc
  useEffect(() => {
    if (!lightboxImage && !actionsMenuOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxImage(null)
        setActionsMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxImage, actionsMenuOpen])

  const updateInputValue = (nextVal: string, caretPos?: number) => {
    setInput(nextVal)
    scheduleDraftPersist(nextVal)
    const pos = caretPos ?? nextVal.length
    setTrigger(detectComposerTrigger(nextVal, pos, activeAgent))
  }

  const removeTriggerToken = (trig: ActiveTrigger): string => {
    const before = input.slice(0, trig.startIndex)
    const after = input.slice(trig.endIndex)
    return `${before}${after}`.replace(/^\s+/, '')
  }

  const handleSelectSlashItem = (item: SlashMenuItem) => {
    const cleaned = trigger ? removeTriggerToken(trigger) : input
    setTrigger(null)
    updateInputValue(cleaned)

    // 1. Native Agent Commands
    if (item.kind === 'native_command' && item.nativeCommand) {
      const cmd = item.nativeCommand
      if (cmd.name === 'compact') {
        void onCompactSession()
        return
      }
      if (cmd.name === 'fork') {
        void onForkSession()
        return
      }
      if (cmd.name === 'mcp') {
        onOpenSettingsSkills()
        return
      }
      // Commands that accept arguments -> activate Native Command Chip!
      setActiveNativeCommand({
        name: cmd.name,
        agentType: cmd.agentType,
        kind: cmd.kind,
        description: cmd.description,
        inputHint: cmd.inputHint
      })
      if (cmd.name === 'plan') {
        void onSwitchConfig({ permissionMode: 'plan' })
      }
      textareaRef.current?.focus()
      return
    }

    // 2. Team / Agent Skills
    if (item.kind === 'skill' && item.skill) {
      setSelectedSkills((prev) =>
        prev.some((s) => s.slug === item.skill!.slug)
          ? prev
          : [
              ...prev,
              {
                slug: item.skill!.slug,
                name: item.skill!.name,
                path: item.skill!.path,
                source: item.skill!.source
              }
            ]
      )
      textareaRef.current?.focus()
      return
    }

    // 3. TBoat Workbench Built-in Commands
    switch (item.builtinId) {
      case 'automation':
        onOpenSchedules('')
        break
      case 'clear':
        void onNewChat()
        break
      case 'model':
        setComposerPopover('model')
        break
      case 'effort':
        setComposerPopover('effort')
        break
      case 'export':
        void onExportMarkdown()
        break
    }
  }

  const handleSelectDollarItem = (item: DollarMenuItem) => {
    const cleaned = trigger ? removeTriggerToken(trigger) : input
    setTrigger(null)
    updateInputValue(cleaned)

    if (item.kind === 'plugin' && item.plugin) {
      const p = item.plugin
      setSelectedMentions((prev) =>
        prev.some((m) => m.kind === 'plugin' && m.id === p.id)
          ? prev
          : [
              ...prev,
              {
                kind: 'plugin',
                id: p.id,
                label: p.displayName || p.name,
                uri: p.uri,
                path: p.path
              }
            ]
      )
    } else if (item.kind === 'skill' && item.skill) {
      const sk = item.skill
      setSelectedSkills((prev) =>
        prev.some((s) => s.slug === sk.slug)
          ? prev
          : [...prev, { slug: sk.slug, name: sk.name, path: sk.path, source: sk.source }]
      )
    }
    textareaRef.current?.focus()
  }

  const handleSelectMentionItem = (item: MentionMenuItem) => {
    const cleaned = trigger ? removeTriggerToken(trigger) : input
    setTrigger(null)
    updateInputValue(cleaned)
    setSelectedMentions((prev) => appendMention(prev, item.mention))
    textareaRef.current?.focus()
  }

  const handlePickFolder = useCallback(async (): Promise<void> => {
    const res = await window.tboat.workspace.pickFolder()
    if (!res.canceled && res.path) {
      const normPicked = res.path.replace(/\\/g, '/').replace(/\/+$/, '')
      const matched = localProjects.find(
        (p) =>
          !p.archived &&
          p.folderPath &&
          p.folderPath.replace(/\\/g, '/').replace(/\/+$/, '') === normPicked
      )
      await onUpdateSession({
        projectId: matched?.id ?? null,
        workspacePath: res.path
      })
    }
  }, [localProjects, onUpdateSession])

  const handleSelectSessionProject = useCallback(
    async (projectId: string | null): Promise<void> => {
      if (!projectId) {
        await onUpdateSession({ projectId: null, workspacePath: null })
        return
      }
      const target = localProjects.find((p) => p.id === projectId) ?? null
      await onUpdateSession({
        projectId: target?.id ?? projectId,
        workspacePath: target?.folderPath ?? null
      })
    },
    [localProjects, onUpdateSession]
  )

  const composerProjectControl: ComposerProjectControl = useMemo(
    () =>
      activeRequirement || session?.requirementId
        ? {
            mode: 'requirement',
            activeProject,
            projects: localProjects,
            workspacePath,
            projectIds: session ? projectMounts(session).map(m => m.projectId) : [],
            primaryLocked: !canManageFolders || !!session?.personalWorktree || !!session?.peerTask || !activeRequirement,
            onSelectProjects: onBindStageLocalProjects,
            worktreePath: session?.worktreePath ?? null,
            worktreeBranch: session?.worktreeBranch ?? null,
            stageBinding: stageBinding ?? null,
            stageProjectSuggestion,
            onAcceptStageProjectSuggestion,
            onOpenAddProject: onCreateLocalProject,
            ensuringWorktree,
            openInApps,
            defaultOpenInAppId: settings.defaultOpenInAppId,
            onRematchProject: onRematchLocalProject,
            onWorktreeCleaned
          }
        : {
            mode: 'session',
            activeProject,
            projects: canSwitchProject ? localProjects : [],
            primaryLocked: !canSwitchProject,
            workspacePath,
            additionalDirectories: session?.additionalDirectories,
            onChangeDirectories: session && canAttachFolders
              ? (dirs: string[]) => onUpdateSession({ additionalDirectories: dirs }, session.id)
              : undefined,
            openInApps,
            defaultOpenInAppId: settings.defaultOpenInAppId,
            onSelectProject: handleSelectSessionProject,
            onPickFolder: canSwitchProject ? handlePickFolder : undefined,
            onEditProject: canSwitchProject ? onEditProject : undefined,
            onCreateProject: canSwitchProject ? onCreateLocalProject : undefined
          },
    [
      activeRequirement,
      canManageFolders,
      session,
      canSwitchProject,
      canAttachFolders,
      activeProject,
      localProjects,
      workspacePath,
      onUpdateSession,
      stageBinding,
      stageProjectSuggestion,
      onAcceptStageProjectSuggestion,
      ensuringWorktree,
      openInApps,
      settings.defaultOpenInAppId,
      onBindStageLocalProjects,
      onRematchLocalProject,
      onCreateLocalProject,
      onWorktreeCleaned,
      handleSelectSessionProject,
      handlePickFolder,
      onEditProject
    ]
  )

  const [editingQueue, setEditingQueue] = useState<{ id: string; text: string } | null>(null)
  const [sendingLive, setSendingLive] = useState(false)
  const typedCommand = !activeNativeCommand && input.trimStart().startsWith('/')
    ? /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(input.trim()) : null
  const matchedNative = typedCommand && getActiveNativeCommands(activeAgent, activeCapability)
    .find(c => c.name.toLowerCase() === typedCommand[1].toLowerCase())
  const isRecognizedSlashCommand =
    !activeNativeCommand &&
    isRecognizedSlashCommandInput({
      input,
      matchedNative,
      workbenchCommands: WORKBENCH_SLASH_COMMANDS,
      isEnterpriseSpace
    })
  const queueInput = foregroundBusy || (backgroundTasks > 0 && Boolean(activeNativeCommand || matchedNative))
  const handleSubmit = async (overrideText?: string, steer = false): Promise<void> => {
    if (sendingLive) return
    let text = (overrideText ?? input).trim()
    let resolvedNativeCmd: PromptNativeCommandRef | undefined = activeNativeCommand || undefined

    if (
      !text &&
      attachments.length === 0 &&
      selectedSkills.length === 0 &&
      !resolvedNativeCmd
    ) {
      return
    }

    // Parse direct typed `/command args` even if user didn't pick from dropdown!
    if (!overrideText && !resolvedNativeCmd && text.startsWith('/')) {
      const match = typedCommand
      if (match) {
        const cmdName = match[1].toLowerCase()
        const restArgs = (match[2] || '').trim()

        if (cmdName === 'automation' && restArgs) {
          cancelDraftPersist()
          setInput('')
          setTrigger(null)
          if (session?.id) void onUpdateSession({ draftText: '' })
          onOpenSchedules(restArgs)
          return
        }

        // Check immediate UI/RPC commands first
        if (!restArgs) {
          if (cmdName === 'compact') {
            cancelDraftPersist()
            setInput('')
            setTrigger(null)
            if (session?.id) void onUpdateSession({ draftText: '' })
            void onCompactSession()
            return
          }
          if (cmdName === 'fork') {
            cancelDraftPersist()
            setInput('')
            setTrigger(null)
            if (session?.id) void onUpdateSession({ draftText: '' })
            void onForkSession()
            return
          }
          if (cmdName === 'mcp') {
            cancelDraftPersist()
            setInput('')
            setTrigger(null)
            if (session?.id) void onUpdateSession({ draftText: '' })
            onOpenSettingsSkills()
            return
          }
          const matchedWb = buildSlashMenuItems('', activeAgent, activeCapability, isEnterpriseSpace).find(
            (x) => x.kind === 'builtin' && x.command === `/${cmdName}`
          )
          if (matchedWb) {
            cancelDraftPersist()
            setInput('')
            setTrigger(null)
            if (session?.id) void onUpdateSession({ draftText: '' })
            handleSelectSlashItem(matchedWb)
            return
          }
        }

        // Check live native agent commands (`/browser open github.com`, `/review check auth`, etc.)
        if (matchedNative) {
          resolvedNativeCmd = {
            name: matchedNative.name,
            agentType: matchedNative.agentType,
            kind: matchedNative.kind,
            description: matchedNative.description,
            inputHint: matchedNative.inputHint
          }
          text = restArgs
        }
      }
    }

    const payload: SendMessageInput = {
      ...(isEnterpriseSpace ? { knowledgeDomain } : {}),
      text:
        text ||
        (resolvedNativeCmd
          ? ''
          : selectedSkills.length > 0
            ? t('chat.defaultSkillPrompt')
            : ''),
      attachments: attachments.length > 0 ? attachments : undefined,
      skills: selectedSkills.length > 0 ? selectedSkills : undefined,
      mentions: selectedMentions.length > 0 ? selectedMentions : undefined,
      nativeCommand: resolvedNativeCmd
    }

    const enqueue = !steer && queueInput && !overrideText
    const waitForAcceptance = steer || backgroundTasks > 0 || enqueue || resolvedNativeCmd?.name === 'goal' ||
      (activeAgent === 'codex' && /^\/goal(?:\s|$)/.test(payload.text))
    if (waitForAcceptance) {
      setSendingLive(true)
      try {
        const accepted = enqueue ? await onEnqueueMessage(payload) : await onSendMessage({ ...payload, steer })
        if (accepted === false || (session && lastSessionIdRef.current !== session.id)) return
      } finally {
        setSendingLive(false)
      }
    }
    cancelDraftPersist()
    setInput('')
    setAttachments([])
    setSelectedSkills([])
    setSelectedMentions([])
    setActiveNativeCommand(null)
    setTrigger(null)
    if (session?.id) {
      void onUpdateSession({ draftText: '' })
    }

    if (!waitForAcceptance) await onSendMessage(payload)
  }

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (trigger) {
      const activeList =
        trigger.kind === 'slash'
          ? slashItems
          : trigger.kind === 'dollar'
            ? dollarItems
            : mentionItems
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (activeList.length > 0) setMenuIndex((i) => (i + 1) % activeList.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (activeList.length > 0)
          setMenuIndex((i) => (i - 1 + activeList.length) % activeList.length)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setTrigger(null)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.nativeEvent.isComposing) {
        if (activeList[menuIndex]) {
          e.preventDefault()
          if (trigger.kind === 'slash') {
            handleSelectSlashItem(slashItems[menuIndex])
          } else if (trigger.kind === 'dollar') {
            handleSelectDollarItem(dollarItems[menuIndex])
          } else {
            handleSelectMentionItem(mentionItems[menuIndex])
          }
          return
        }
      }
    }

    if (e.key === 'Backspace' && !input && activeNativeCommand) {
      setActiveNativeCommand(null)
      return
    }

    if (shouldSubmitComposer(e, settings.sendKey)) {
      e.preventDefault()
      void handleSubmit()
    }
  }

  const commitTitle = async (): Promise<void> => {
    const trimmed = titleDraft.trim()
    setEditingTitle(false)
    if (trimmed && session && trimmed !== session.title) {
      await onUpdateSession({ title: trimmed })
    }
  }

  const canSend = Boolean(
    input.trim() || attachments.length > 0 || selectedSkills.length > 0 || activeNativeCommand
  )
  const dragPresence = usePresence(dragActive, 160)
  const triggerPresence = usePresence(Boolean(trigger), 150)
  const shownTrigger = useRetainedValue(trigger, triggerPresence.mounted)
  const lightboxPresence = usePresence(Boolean(lightboxImage), 180)
  const shownLightbox = useRetainedValue(lightboxImage, lightboxPresence.mounted)

  const sendKeyLabel = settings.sendKey === 'cmd_enter' ? '⌘ Enter' : 'Enter'

  const composerNode = (
    <div className={`relative mx-auto w-full ${chatMaxWidthClass}`}>
      {session?.compactionStartedAt && (
        <CompactionStatus
          startedAt={session.compactionStartedAt}
          auto={session.compactionAuto}
          onSkip={session.compactionAuto && onSkipAutoCompact ? () => void onSkipAutoCompact() : undefined}
        />
      )}
      {queuedMessages.length > 0 && (
        <div className="animate-fade-up mx-2 mb-2">
          <div className="flex items-center gap-2 px-2 pb-1 text-caption font-medium text-[var(--ink-muted)]">
            <ListPlus strokeWidth={1.75} className="size-4" />
            {t('chat.queue.title', { count: queuedMessages.length })}
          </div>
          <ol className="max-h-[min(10rem,30vh)] overflow-y-auto">
            {queuedMessages.map((q, index) => {
              const preview = [
                q.nativeCommand && `/${q.nativeCommand.name}`,
                q.text || q.attachments?.map(a => a.name).join(', ')
              ].filter(Boolean).join(' ')

              return (
                <li
                  key={q.id}
                  className="group/queued flex items-center gap-2 rounded-lg py-0.5 ps-2 pe-1 text-body-sm transition-colors hover:bg-[var(--bg-hover)] focus-within:bg-[var(--bg-hover)]"
                >
                  <span aria-hidden="true" className="w-4 shrink-0 text-center text-caption text-[var(--ink-muted)] tabular-nums">
                    {index + 1}
                  </span>
                  {editingQueue?.id === q.id && session ? (
                    <form
                      className="flex min-w-0 flex-1 items-center py-1"
                      onSubmit={e => {
                        e.preventDefault()
                        void window.tboat.agent.editQueue(session.id, q.id, editingQueue.text).then(ok => {
                          if (ok) setEditingQueue(null)
                        })
                      }}
                    >
                      <textarea
                        autoFocus
                        rows={2}
                        aria-label={locale.startsWith('zh') ? '编辑' : 'Edit'}
                        value={editingQueue.text}
                        onChange={e => setEditingQueue({ id: q.id, text: e.target.value })}
                        onKeyDown={e => { if (e.key === 'Escape') setEditingQueue(null) }}
                        className="me-2 min-w-0 flex-1 rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[var(--ink-primary)] focus:border-[var(--accent)]"
                      />
                      <button
                        type="submit"
                        disabled={!editingQueue.text.trim()}
                        title={t('common.save')}
                        className="studio-action studio-action-accent size-7 p-0"
                      >
                        <Check strokeWidth={1.75} className="size-4" />
                      </button>
                      <button type="button" onClick={() => setEditingQueue(null)} title={t('common.cancel')} className="studio-action studio-action-icon">
                        <X strokeWidth={1.5} className="size-3.5" />
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate text-[var(--ink-primary)]" title={preview}>
                        {preview}
                      </span>
                      <div className="flex shrink-0 items-center">
                        <div className="sr-only flex group-hover/queued:not-sr-only group-focus-within/queued:not-sr-only pointer-coarse:not-sr-only">
                          {session && queuedMessages.length > 1 && (
                            <>
                              <button
                                type="button"
                                title={locale.startsWith('zh') ? '上移' : 'Move up'}
                                disabled={index === 0}
                                className="studio-action studio-action-icon disabled:opacity-25"
                                onClick={() => void window.tboat.agent.editQueue(session.id, q.id, index - 1)}
                              >
                                <ChevronUp strokeWidth={1.75} className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                title={locale.startsWith('zh') ? '下移' : 'Move down'}
                                disabled={index === queuedMessages.length - 1}
                                className="studio-action studio-action-icon disabled:opacity-25"
                                onClick={() => void window.tboat.agent.editQueue(session.id, q.id, index + 1)}
                              >
                                <ChevronDown strokeWidth={1.75} className="size-3.5" />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            title={locale.startsWith('zh') ? '编辑' : 'Edit'}
                            onClick={() => setEditingQueue({ id: q.id, text: q.text })}
                            className="studio-action studio-action-icon"
                          >
                            <Pencil strokeWidth={1.5} className="size-3.5" />
                          </button>
                        </div>
                        <button
                          type="button"
                          disabled={isCompacting || isWaitingApproval || (isRunning && Boolean(q.nativeCommand)) || sendingLive}
                          onClick={() => {
                            setSendingLive(true)
                            void onInterruptAndSendQueued(q).finally(() => setSendingLive(false))
                          }}
                          title={t('chat.queue.sendNow')}
                          aria-label={t('chat.queue.sendNow')}
                          className="studio-action studio-action-accent size-7 p-0"
                        >
                          <Send strokeWidth={1.75} className="size-3.5 fill-[var(--accent-soft)]" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void onRemoveQueuedMessage(q.id)}
                          title={t('chat.queue.remove')}
                          className="studio-action studio-action-icon hover:text-rose-600 dark:hover:text-rose-400"
                        >
                          <X strokeWidth={1.5} className="size-3.5" />
                        </button>
                      </div>
                    </>
                  )}
                </li>
              )
            })}
          </ol>
        </div>
      )}

      {/* Portaled 100% Opaque / Slash, $ Dollar, or @ Mention Popover */}
      <PortalPopover
        open={Boolean(trigger)}
        anchorRef={composerDockRef}
        side="top"
        align="stretch"
        sideOffset={8}
        className="overflow-hidden rounded-xl"
      >
        {shownTrigger?.kind === 'slash' && (
          <SlashCommandMenu
            items={slashItems}
            selectedIndex={menuIndex}
            onHoverIndex={setMenuIndex}
            onSelect={handleSelectSlashItem}
          />
        )}

        {shownTrigger?.kind === 'dollar' && (
          <DollarMenu
            items={dollarItems}
            selectedIndex={menuIndex}
            onHoverIndex={setMenuIndex}
            onSelect={handleSelectDollarItem}
          />
        )}

        {shownTrigger?.kind === 'mention' && (
          <MentionMenu
            {...mentionMenu}
            selectedIndex={menuIndex}
            onHoverIndex={setMenuIndex}
            onSelect={handleSelectMentionItem}
            onPickFolder={activeRequirement || session?.requirementId ? undefined : () => void handlePickFolder()}
          />
        )}
      </PortalPopover>

      {/* Floating Tactile Studio Composer Dock */}
      <div ref={composerDockRef} className="studio-composer">
        {pendingQuestions.length > 0 && (
          <QuestionPanel key={session?.id} questions={pendingQuestions} onRespond={onRespondAskQuestion} />
        )}
        {/* Provider Readiness Strip (shown only when disabled / uninstalled / unauthenticated) */}
        {(() => {
          if (providers.length === 0) return null
          const enabledList = providers.filter((p) => p.enabled)
          const currentProvider = providers.find((p) => p.id === activeAgent)
          let noticeText: string | null = null
          let actionLabel = t('chat.provider.actionDefault')
          if (enabledList.length === 0) {
            noticeText = t('chat.provider.noneEnabled')
            actionLabel = t('chat.provider.actionEnable')
          } else if (currentProvider && !currentProvider.enabled) {
            noticeText = t('chat.provider.disabled', { name: currentProvider.name })
            actionLabel = t('chat.provider.actionManage')
          } else if (currentProvider && !currentProvider.installed) {
            noticeText = t('chat.provider.notInstalled', {
              name: currentProvider.name,
              binary: currentProvider.binaryName
            })
            actionLabel = t('chat.provider.actionInstall')
          } else if (currentProvider && currentProvider.authStatus === 'unauthenticated') {
            noticeText = t('chat.provider.unauthenticated', { name: currentProvider.name })
            actionLabel = t('chat.provider.actionLogin')
          }
          if (!noticeText) return null
          return (
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-amber-500/[0.07] px-3.5 py-2 text-caption text-amber-800 dark:text-amber-300">
              <div className="flex min-w-0 items-center gap-2">
                <PlugZap strokeWidth={1.5} className="size-3.5 shrink-0" />
                <span className="truncate">{noticeText}</span>
              </div>
              {onOpenSettingsProviders && (
                <button
                  type="button"
                  onClick={() => onOpenSettingsProviders(activeAgent)}
                  className="shrink-0 rounded-md bg-[var(--accent)] px-2.5 py-0.5 text-micro font-medium text-[var(--accent-fg)] transition hover:opacity-90"
                >
                  {actionLabel}
                </button>
              )}
            </div>
          )
        })()}

        {activeAgent === 'antigravity' && (activeNativeCommand?.name === 'schedule' ||
          (!activeNativeCommand && /^\/schedule(?:\s|$)/.test(input.trimStart()))) && (
          <div className="px-3.5 pt-2.5 text-caption text-[var(--ink-secondary)]">
            {locale.startsWith('zh') ? '由 Antigravity 在当前会话中计时。会话关闭后可能停止。'
              : 'Antigravity schedules this in the current session. It may stop when the session closes.'}
            {session && !session.groupSessionId && session.sessionRole !== 'requirement_bot' &&
              <button type="button" onClick={() => onOpenSchedules()}
                className="ml-2 text-[var(--accent-ink)] hover:underline">
                {locale.startsWith('zh') ? '安排定时跟进' : 'Schedule a follow-up'}
              </button>}
          </div>
        )}
        {/* Active Native Command + Skills + Mentions + Attachments Chips */}
        {(activeNativeCommand ||
          selectedSkills.length > 0 ||
          selectedMentions.length > 0 ||
          attachments.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5">
            {activeNativeCommand && (
              <span className="animate-chip-in inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-0.5 font-mono text-caption font-medium text-[var(--accent-fg)]">
                <span>/{activeNativeCommand.name}</span>
                <button
                  type="button"
                  onClick={() => setActiveNativeCommand(null)}
                  className="rounded p-0.5 opacity-75 transition hover:opacity-100"
                  title={t('chat.chip.clearNativeCommand')}
                >
                  <X strokeWidth={1.5} className="size-3" />
                </button>
              </span>
            )}

            {selectedSkills.map((sk) => (
              <span
                key={`sk-${sk.slug}`}
                className="animate-chip-in inline-flex items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-caption font-medium text-[var(--ink-primary)]"
              >
                <span>/{sk.slug}</span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedSkills((prev) => prev.filter((x) => x.slug !== sk.slug))
                  }
                  className="rounded p-0.5 text-[var(--ink-muted)] transition hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-3" />
                </button>
              </span>
            ))}

            <MentionChips mentions={selectedMentions} onChange={setSelectedMentions} />

            {attachments.map((att) => (
              <span
                key={att.id}
                className="animate-chip-in inline-flex items-center gap-1.5 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-caption text-[var(--ink-secondary)]"
              >
                {att.kind === 'image' && att.previewDataUrl ? (
                  <button
                    type="button"
                    onClick={() => setLightboxImage(att)}
                    className="flex items-center gap-1.5"
                    title={t('chat.chip.previewImage')}
                  >
                    <img
                      src={att.previewDataUrl}
                      alt={att.name}
                      className="size-4.5 rounded object-cover"
                    />
                    <span className="max-w-[120px] truncate">{att.name}</span>
                  </button>
                ) : (
                  <>
                    {att.kind === 'image' ? (
                      <ImageIcon strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                    ) : (
                      <FileText strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                    )}
                    <span className="max-w-[140px] truncate">{att.name}</span>
                    {att.size ? (
                      <span className="text-micro text-[var(--ink-muted)]">
                        {formatBytes(att.size)}
                      </span>
                    ) : null}
                  </>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                  }
                  className="rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Textarea */}
        <textarea
          ref={textareaRef}
          readOnly={sendingLive}
          rows={2}
          value={input}
          onChange={(e) => updateInputValue(e.target.value, e.target.selectionStart)}
          onClick={(e) =>
            setTrigger(
              detectComposerTrigger(
                e.currentTarget.value,
                e.currentTarget.selectionStart,
                activeAgent
              )
            )
          }
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
              setTrigger(
                detectComposerTrigger(
                  e.currentTarget.value,
                  e.currentTarget.selectionStart,
                  activeAgent
                )
              )
            }
          }}
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={handleComposerKeyDown}
          placeholder={
            activeNativeCommand
              ? activeNativeCommand.inputHint ||
                t('chat.placeholder.nativeCommand', {
                  name: activeNativeCommand.name,
                  sendKey: sendKeyLabel
                })
              : isWaitingApproval
                ? t(pendingQuestions.length ? 'chat.composer.queueTitle' : 'chat.placeholder.waitingApproval')
                : isCompacting
                  ? t('chat.composer.queueTitle')
                : isRunning && !backgroundTasks
                  ? t('chat.placeholder.running', { sendKey: sendKeyLabel })
                  : activeAgent === 'codex'
                    ? t('chat.placeholder.codex', { sendKey: sendKeyLabel })
                    : t('chat.placeholder.antigravity', { sendKey: sendKeyLabel })
          }
          className={COMPOSER_TEXTAREA_CLASS}
        />

        <div className="composer-toolbar flex items-center gap-2 px-3 pt-1 pb-2.5">
          <ComposerControls
            agentType={activeAgent}
            modelId={activeModelId}
            reasoningEffort={activeEffort}
            serviceTier={activeTier}
            permissionMode={activePerm}
            usage={session?.usage ?? null}
            showUsageMetrics={settings.showUsageMetrics}
            projectControl={showProjectControl ? composerProjectControl : null}
            providers={providers}
            enabledAgents={settings.enabledAgents}
            modelCatalog={modelCatalog}
            openPopover={composerPopover}
            onOpenPopoverChange={setComposerPopover}
            onSwitchConfig={onSwitchConfig}
            onRefreshCatalog={onRefreshCatalog}
            compactDisabled={isRunning || isWaitingApproval}
            onCompact={onCompactSession}
            onOpenProviderSettings={onOpenSettingsProviders}
          />

          <div className="composer-actions flex shrink-0 items-center gap-0.5">
            {isRunning && !backgroundTasks && !isCompacting && canSend && !activeNativeCommand && !isRecognizedSlashCommand && (
              <>
                <button
                  type="button"
                  disabled={sendingLive}
                  onClick={() => void handleSubmit(undefined, true)}
                  aria-label={t('chat.queue.sendNow')}
                  title={locale.startsWith('zh') ? '把补充要求交给正在执行的 Agent' : 'Steer the current turn'}
                  className="composer-live studio-action studio-action-accent"
                >
                  <Send strokeWidth={1.75} className="size-3.5 fill-[var(--accent-soft)]" />
                  <span>{t('chat.queue.sendNow')}</span>
                </button>
                <span aria-hidden="true" className="h-3.5 w-px bg-[var(--border-hairline)] @max-[650px]/composer:hidden" />
              </>
            )}
            {queueInput && canSend && (
              <button
                type="button"
                onClick={() => void handleSubmit()}
                aria-label={t('chat.composer.queue')}
                title={t('chat.composer.queueTitle')}
                className="composer-live studio-action font-medium"
              >
                <ListPlus strokeWidth={1.75} className="size-4" />
                <span>{t('chat.composer.queue')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handlePickFiles()}
              title={t('chat.composer.attachTitle')}
              className={COMPOSER_TOOL_CLASS}
            >
              <Paperclip strokeWidth={1.5} className="size-3.5" />
            </button>

            {foregroundBusy ? (
              <button
                key="btn-stop"
                type="button"
                onClick={() => void onAbortTurn()}
                title={t('chat.composer.stopTitle')}
                className={COMPOSER_SUBMIT_CLASS}
              >
                <Square strokeWidth={1.5} className="size-3 fill-current" />
              </button>
            ) : !queueInput && (
              <button
                key="btn-send"
                aria-label={t('chat.composer.sendTitle', { sendKey: sendKeyLabel })}
                type="button"
                disabled={!canSend || sendingLive}
                onClick={() => void handleSubmit()}
                title={t('chat.composer.sendTitle', { sendKey: sendKeyLabel })}
                className={COMPOSER_SUBMIT_CLASS}
              >
                <ArrowUp strokeWidth={1.75} className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )

  const renderHeaderInHull = Boolean(sidebarCollapsed && collapsedHeaderPortalTarget)
  const requirementHeader = useRef<HTMLElement>(null)
  const [compactStageActions, setCompactStageActions] = useState(false)
  const showRequirementHeader = Boolean(activeRequirement)
  useLayoutEffect(() => {
    const header = requirementHeader.current
    if (!header) return
    const syncWidth = () => setCompactStageActions(header.clientWidth < 640)
    syncWidth()
    const observer = new ResizeObserver(syncWidth)
    observer.observe(header)
    return () => observer.disconnect()
  }, [showRequirementHeader, renderHeaderInHull])
  const requirementPerspective = activeRequirement
    ? deriveMyRequirementPerspective(activeRequirement, currentUserId, pendingChangeNotifications)
    : null
  const stageChange = activeRequirementStage && requirementPerspective?.pendingChangeNotifications.find(
    n => !n.stageId || n.stageId === activeRequirementStage.id
  )
  const inGroupChat = Boolean(activeRequirement && activeReqTabKind === 'group_chat')
  const headerLeftPadClass = sidebarCollapsed
    ? isMac
      ? 'pl-[var(--chrome-mac-after-rail)]'
      : 'pl-3.5'
    : 'pl-4'

  const sessionActions = !inGroupChat && session && !session.groupSessionId && session.sessionRole !== 'requirement_bot' && (
    <div className="relative shrink-0">
      <button
        ref={actionsBtnRef}
        type="button"
        onClick={() => {
          setActionsMenuOpen((v) => !v)
        }}
        title={t('chat.header.moreActions')}
        aria-label={t('chat.header.moreActions')}
        aria-expanded={actionsMenuOpen}
        className="studio-action studio-action-icon"
      >
        <MoreHorizontal strokeWidth={1.5} className="size-4" />
      </button>
      <PortalPopover
        open={actionsMenuOpen}
        onClose={() => setActionsMenuOpen(false)}
        anchorRef={actionsBtnRef}
        side="bottom"
        align="right"
        sideOffset={6}
        className="max-h-[76vh] w-52 overflow-y-auto rounded-xl p-1"
      >
        <button type="button" onClick={() => { setActionsMenuOpen(false); onOpenSchedules() }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]">
          <Clock strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          {locale.startsWith('zh') ? '安排定时跟进' : 'Schedule a follow-up'}
        </button>
        {!session.requirementId && isEnterpriseSpace && onPromoteToRequirement && (
          <button
            type="button"
            onClick={() => {
              setActionsMenuOpen(false)
              onPromoteToRequirement()
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <ArrowRight strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
            <span>{t('req.promote.button')}</span>
          </button>
        )}
        {canMaintainKnowledge && activePerm !== 'plan' && (
            <button
              type="button"
              disabled={isRunning || isWaitingApproval}
              onClick={() => {
                setActionsMenuOpen(false)
                void onSendMessage({ text: t('knowledge.classifyPrompt'), knowledgeDomain })
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-caption text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <Layers strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
              {t('knowledge.classify')}
            </button>
          )}
        <div className="my-1 h-px bg-[var(--border-hairline)]" />
        <button
          type="button"
          onClick={() => {
            setActionsMenuOpen(false)
            void onForkSession()
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
        >
          <GitFork strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          <span>{t('chat.header.forkChat')}</span>
        </button>
        {session.workspacePath && (
          <button type="button" onClick={() => { setActionsMenuOpen(false); onPeerTask(session) }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]">
            <FileDiff strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
            {locale.startsWith('zh') ? '跨引擎协作' : 'Cross-agent tasks'}
          </button>
        )}
        {sessions.some(s => s.id === session.peerTask?.sourceId || s.peerTask?.sourceId === session.id) && (
          <div className="max-h-28 overflow-auto">
            {sessions.filter(s => s.id === session.peerTask?.sourceId || s.peerTask?.sourceId === session.id).map(s => (
              <button key={s.id} type="button" title={s.title} onClick={() => { setActionsMenuOpen(false); onSelectPeer(s.id) }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]">
                <ArrowUpRight className="size-3.5 shrink-0" />
                <span className="truncate">{s.id === session.peerTask?.sourceId ? (locale.startsWith('zh') ? '返回原会话 · ' : 'Back · ') : ''}{s.title}</span>
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          disabled={isRunning || isWaitingApproval}
          onClick={() => {
            setActionsMenuOpen(false)
            void onCompactSession()
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
        >
          <Minimize2 strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          <span>{t('chat.header.compactContext')}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActionsMenuOpen(false)
            void onExportMarkdown()
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
        >
          <Download strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          <span>{t('chat.header.exportMarkdown')}</span>
        </button>
        {workspacePath && availableOpenIn.length > 0 && (
          <>
            <div className="my-1 h-px bg-[var(--border-hairline)]" />
            <div className="px-2.5 py-1 text-micro font-medium text-[var(--ink-muted)]">
              {t('chat.header.openInExternal')}
            </div>
            {availableOpenIn.map((app) => {
              const isPreferred =
                settings.defaultOpenInAppId &&
                settings.defaultOpenInAppId !== 'auto' &&
                app.id === settings.defaultOpenInAppId
              return (
                <button
                  key={app.id}
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false)
                    void window.tboat?.workspace.openInApp(workspacePath, app.id)
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate">{app.name}</span>
                    {isPreferred && (
                      <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-micro font-medium text-[var(--accent-ink)]">
                        {t('chat.header.defaultBadge')}
                      </span>
                    )}
                  </span>
                  <ExternalLink
                    strokeWidth={1.5}
                    className="size-3 shrink-0 text-[var(--ink-muted)]"
                  />
                </button>
              )
            })}
          </>
        )}
        {isEnterpriseSpace && (syncedSkills?.activeCount ?? 0) > 0 && (
          <>
            <div className="my-1 h-px bg-[var(--border-hairline)]" />
            <button
              type="button"
              onClick={() => {
                setActionsMenuOpen(false)
                onOpenSettingsSkills()
              }}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <span className="inline-flex items-center gap-2">
                <Layers strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                {t('chat.header.activeTeamSkills')}
              </span>
              <span className="font-mono text-micro text-[var(--ink-muted)]">
                {syncedSkills?.activeCount}
              </span>
            </button>
          </>
        )}
      </PortalPopover>
    </div>
  )

  const showGroupChat = inGroupChat && Boolean(requirementGroupChatPane)
  const sessionId = session?.id
  // Drawer and composer state can change without rebuilding the conversation.
  const messageRows = useMemo(() => {
    if (showGroupChat || !sessionId) return null
    return messages.map((msg, index) => {
      if (msg.role === 'system') {
        return (
          <CompactSystemNotice
            key={msg.id}
            msg={msg}
            onUndoExtractedKnowledge={onUndoExtractedKnowledge}
            onViewExtractedKnowledge={onViewExtractedKnowledge}
            canUndoExtractedKnowledge={canUndoExtractedKnowledge}
            undoneKnowledgeKeys={undoneKnowledgeKeys}
          />
        )
      }

      if (msg.role === 'user') {
        return (
          <div key={msg.id} id={`turn-${msg.id}`} data-nav-preview={promptPreview(msg)}
            className="group/msg animate-msg-user flex flex-col items-end">
            <div className="max-w-[82%] space-y-1.5">
              <UserMessageContent msg={msg} onViewImage={setLightboxImage} />

              {/* Quiet User Hover Toolbar */}
              <div className="flex translate-y-0.5 items-center justify-end gap-1 opacity-0 transition-[transform,opacity] duration-150 group-hover/msg:translate-y-0 group-hover/msg:opacity-100">
                <span className="mr-1 text-micro text-[var(--ink-muted)]">
                  {formatShortTime(msg.createdAt)}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    if (await copyText(msg.text || '')) {
                      setCopiedMsgId(msg.id)
                      window.setTimeout(() => setCopiedMsgId(null), 1400)
                    }
                  }}
                  title={t('common.copy')}
                  className="studio-press rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  {copiedMsgId === msg.id ? (
                    <Check strokeWidth={1.5} key="ok" className="animate-pop-in size-3 text-emerald-500" />
                  ) : (
                    <Copy strokeWidth={1.5} key="cp" className="size-3" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void onForkSession(msg.id)}
                  title={t('chat.message.forkHereTitle')}
                  className="studio-press rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <GitFork strokeWidth={1.5} className="size-3" />
                </button>
                <button
                  type="button"
                  disabled={isRunning || isWaitingApproval}
                  onClick={() => setRewindTarget({ sessionId, msg })}
                  title={t('chat.message.rewindTitle')}
                  className="studio-press inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                >
                  <RotateCcw strokeWidth={1.5} className="size-3" />
                  <span>{t('chat.message.rewind')}</span>
                </button>
              </div>
            </div>
          </div>
        )
      }

      // Assistant message
      if (msg.blocks.length && msg.blocks.every(isPendingQuestion) && !msg.corrections?.length && !msg.subagents?.length) {
        return null
      }
      const isLastMsg = index === messages.length - 1
      const isActiveTurn = isLastMsg && isRunning && !isCompacting
      const { items, settled, showProgress } = groupReply(msg, isActiveTurn)
      const fullMarkdown = extractMessageMarkdown(msg)

      return (
        <div key={msg.id} id={`turn-${msg.id}`} data-nav-reply={fullMarkdown.slice(0, 240)}
          className="chat-reply group/msg animate-msg-assistant space-y-2">
          <AssistantReplyHeader
            agent={activeAgent}
            createdAt={msg.createdAt}
            durationMs={settings.showUsageMetrics ? msg.durationMs : null}
          />
          {msg.subagents?.length ? (
            <SubagentList
              agents={msg.subagents}
              live={!settled}
              parentSessionId={sessionId}
              parentSession={session}
              subagentSessionsById={subagentSessionsById}
              modelCatalog={modelCatalog}
              onInspectSubagent={onInspectSubagent && (id => onInspectSubagent(id, msg.id))}
              onCancelSubagent={onCancelSubagent}
              onRespondApproval={onRespondApproval}
              onRespondAskQuestion={onRespondAskQuestion}
              onReplySubagentQuestion={onReplySubagentQuestion}
            />
          ) : null}
          <ChatMediaContext.Provider value={{
            sessionId,
            renderImage: filePath => {
              if (msg.blocks.some(b => b.type === 'generated_image' && b.path === filePath)) return null
              return <GeneratedImage key={filePath} sessionId={sessionId}
                block={{ status: 'completed', path: filePath }} onViewImage={setLightboxImage} />
            }
          }}>
            <AssistantReplyBlocks
              items={items}
              showProgress={showProgress && !backgroundTasks}
              reserveProgressSpace={isActiveTurn && !backgroundTasks}
              expandToolsByDefault={settings.expandToolsByDefault}
              expandThinkingByDefault={settings.expandThinkingByDefault}
              onFileLink={onFileLink}
              onInspectFile={onInspectFile}
              onRespondApproval={onRespondApproval}
              onRevealBrowser={onRevealBrowser}
              onUndoExtractedKnowledge={onUndoExtractedKnowledge}
              onViewExtractedKnowledge={onViewExtractedKnowledge}
              canUndoExtractedKnowledge={canUndoExtractedKnowledge}
              undoneKnowledgeKeys={undoneKnowledgeKeys}
              renderImage={(block) => (
                <GeneratedImage key={block.id} sessionId={sessionId} block={block} onViewImage={setLightboxImage} />
              )}
              renderCorrection={(input) => (
                <div key={input.id} id={`turn-${input.id}`} data-nav-preview={promptPreview(input)}
                  className="animate-msg-user flex flex-col items-end py-2">
                  <div className="max-w-[82%] space-y-1.5">
                    <UserMessageContent msg={input} onViewImage={setLightboxImage} />
                    <div className="text-right text-micro text-[var(--ink-muted)]">
                      {locale.startsWith('zh') ? '本轮补充' : 'Steered'} · {formatShortTime(input.createdAt)}
                    </div>
                  </div>
                </div>
              )}
            />
          </ChatMediaContext.Provider>

          {isActiveTurn && backgroundTasks > 0 && (
            <div className="flex items-center gap-2 py-2 text-caption text-[var(--ink-muted)]">
              <Clock className="size-3.5" strokeWidth={1.5} />
              <span role="status">
                {locale.startsWith('zh') ? `${backgroundTasks} 个后台任务运行中`
                  : `${backgroundTasks} background task${backgroundTasks === 1 ? '' : 's'} running`}
              </span>
              <button type="button" onClick={() => void onAbortTurn()}
                title={locale.startsWith('zh') ? '停止本轮任务' : 'Stop this turn'}
                className="rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]">
                {locale.startsWith('zh') ? '停止' : 'Stop'}
              </button>
            </div>
          )}

          {msg.planning && fullMarkdown && !isActiveTurn && (
            <button type="button" className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-soft)] px-3 py-1.5 text-caption font-medium text-[var(--accent-ink)]"
              onClick={() => setReviewPlan({ sessionId, steps: [], proposal: fullMarkdown })}>
              <ListChecks className="size-3.5" />{locale.startsWith('zh') ? '评审方案' : 'Review proposal'}
            </button>
          )}
          {!isActiveTurn && fullMarkdown && (
            <div className="flex translate-y-0.5 items-center gap-1 pt-0.5 opacity-0 transition-[transform,opacity] duration-150 group-hover/msg:translate-y-0 group-hover/msg:opacity-100">
              <button
                type="button"
                onClick={async () => {
                  if (await copyText(fullMarkdown)) {
                    setCopiedMsgId(msg.id)
                    window.setTimeout(() => setCopiedMsgId(null), 1400)
                  }
                }}
                className="studio-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {copiedMsgId === msg.id ? (
                  <Check strokeWidth={1.5} key="ok" className="animate-pop-in size-3 text-emerald-500" />
                ) : (
                  <Copy strokeWidth={1.5} key="cp" className="size-3" />
                )}
                <span>{copiedMsgId === msg.id ? t('common.copied') : t('common.copy')}</span>
              </button>
              <button
                type="button"
                onClick={() => void onForkSession(msg.id)}
                className="studio-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <GitFork strokeWidth={1.5} className="size-3" />
                <span>{t('chat.message.forkHere')}</span>
              </button>
            </div>
          )}
        </div>
      )
    })
  }, [
    showGroupChat, sessionId, messages, activeAgent, isRunning, isCompacting, isWaitingApproval,
    backgroundTasks, settings.showUsageMetrics, settings.expandToolsByDefault, settings.expandThinkingByDefault,
    locale, t, copiedMsgId, onForkSession, onFileLink, onInspectFile, onRevealBrowser, onAbortTurn,
    subagentSessionsById, onInspectSubagent, onCancelSubagent, onRespondApproval, onRespondAskQuestion,
    onReplySubagentQuestion, onUndoExtractedKnowledge, onViewExtractedKnowledge, canUndoExtractedKnowledge,
    undoneKnowledgeKeys
  ])

  return (
    <div
      className="chat-canvas relative flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]"
      onDragOver={(e) => {
        e.preventDefault()
        if (!dragActive) setDragActive(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false)
      }}
      onDrop={(e) => {
        setDragActive(false)
        if (!inGroupChat) handleDrop(e)
      }}
    >
      {/* Drag Overlay */}
      {dragPresence.mounted ? (
        <div
          data-state={dragPresence.dataState}
          className="tboat-backdrop pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--border-strong)] bg-[var(--accent-soft)] backdrop-blur-[2px]"
        >
          <div
            data-state={dragPresence.dataState}
            className="tboat-dialog-panel studio-popover rounded-xl px-5 py-3 text-body font-medium text-[var(--ink-primary)]"
          >
            {t('chat.dragOverlay')}
          </div>
        </div>
      ) : null}

      {/* Workbench 44px Header — Requirement Workspace OR Direct Project Chat (ZERO stage pipeline bar!) */}
      {activeRequirement && requirementPerspective ? (() => {
        const perspective = requirementPerspective
        const myStage = perspective.isAssignedToMe
          ? (activeRequirementStage
              ? perspective.myStages.find((s) => s.id === activeRequirementStage.id) ?? null
              : perspective.primaryStage)
          : null
        const displayStage = myStage ?? activeRequirementStage
        const displayHasPendingChange = myStage
          ? perspective.pendingChangeNotifications.some(
              (n) => !n.stageId || n.stageId === myStage.id
            )
          : false
        const displayHasUpstreamHandoff = myStage
          ? myStage.id === perspective.primaryStage?.id
            ? perspective.hasUpstreamHandoff
            : deriveMyRequirementPerspective(
                {
                  id: activeRequirement.id,
                  stages: activeRequirement.stages.map((s) => ({
                    ...s,
                    assigneeUserId: s.id === myStage.id ? currentUserId : null,
                    assigneeUserIds: s.id === myStage.id && currentUserId ? [currentUserId] : []
                  })),
                  latestHandoffs: activeRequirement.latestHandoffs
                },
                currentUserId
              ).hasUpstreamHandoff
          : false
        const reqHeaderEl = (
          <header
            ref={requirementHeader}
            className={
              renderHeaderInHull
                ? `chat-header tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] w-full shrink-0 items-center justify-between gap-2 border-b-0 bg-[var(--bg-rail)] pr-3 ${headerLeftPadClass}`
                : `chat-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] pr-3 ${headerLeftPadClass}`
            }
          >
              <div className="titlebar-no-drag flex min-w-0 flex-1 items-center gap-2">
                <button
                  type="button"
                  onClick={() => onRequirementDrawerOpenChange?.(!requirementDrawerOpen)}
                  title={t('chat.inspectorTab.requirementTitle')}
                  className="requirement-title flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="shrink-0 font-mono text-caption text-[var(--ink-muted)]">
                    {activeRequirement.code}
                  </span>
                  <span className="shrink-0 text-[var(--ink-muted)]/50">/</span>
                  <span className="truncate text-body-sm font-medium text-[var(--ink-primary)]">
                    {activeRequirement.title}
                  </span>
                </button>
                <RequirementBoardStatusBadge
                  status={getRequirementDerivedStatus(activeRequirement)}
                />

                {compactStageActions && (!myStage || perspective.myStages.length <= 1) ? null : myStage ? (
                  <MyStageSwitcher
                    requirementId={activeRequirement.id}
                    allStages={activeRequirement.stages}
                    myStages={perspective.myStages}
                    focusedStage={myStage}
                    currentUserId={currentUserId}
                    notifications={pendingChangeNotifications}
                    hasUpstreamHandoff={displayHasUpstreamHandoff}
                    onSelectStage={(sid) => onFocusOwnStage?.(sid)}
                  />
                ) : displayStage ? (
                  <MyStatusPill
                    status={displayStage.status}
                    hasPendingChange={displayHasPendingChange}
                    hasUpstreamHandoff={displayHasUpstreamHandoff}
                    stageName={displayStage.name}
                    variant="inline"
                    className="hidden sm:inline-flex"
                    maxTextClassName="max-w-[180px]"
                  />
                ) : null}
              </div>

              <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
                {displayStage ? (
                  <StageActionBar
                    compact={compactStageActions}
                    stage={displayStage}
                    allStages={activeRequirement.stages}
                    allHandoffs={
                      requirementStageContext?.requirement?.id === activeRequirement.id
                        ? requirementStageContext.allHandoffs
                        : activeRequirement.latestHandoffs
                    }
                    hasUpstreamHandoff={displayHasUpstreamHandoff}
                    currentUserId={currentUserId}
                    busyStageId={startingStageId}
                    requirementCanceled={Boolean(activeRequirement.canceledAt)}
                    onStart={onStartRequirementStage}
                    onComplete={(sid) => onOpenHandoffModal?.(sid)}
                    onContinue={onContinueOwnStage}
                    onDispatch={(kind, sid) => onOpenDispatchModal?.(kind, sid)}
                    onBlock={onBlockRequirementStage}
                    onUnblock={onUnblockRequirementStage}
                    onReopen={onReopenRequirementStage}
                    onSkip={onSkipRequirementStage}
                    onRestore={onRestoreRequirementStage}
                    onCancelRequirement={onCancelRequirement}
                    onReopenRequirement={onReopenRequirement}
                  />
                ) : null}

                {requirementInspector && onRequirementDrawerOpenChange && (
                  <button
                    type="button"
                    data-testid="req-inspector-drawer-toggle"
                    onClick={() => onRequirementDrawerOpenChange(!requirementDrawerOpen)}
                    title={t('chat.inspectorTab.requirementTitle')}
                    aria-label={t('chat.inspectorTab.requirementTitle')}
                    aria-pressed={requirementDrawerOpen}
                    className="studio-action studio-action-icon"
                  >
                    <PanelRight strokeWidth={1.5} className="size-4" />
                  </button>
                )}
                  {sessionActions}
              </div>
          </header>
        )

        return (
          <>
            {renderHeaderInHull && collapsedHeaderPortalTarget
              ? createPortal(reqHeaderEl, collapsedHeaderPortalTarget)
              : reqHeaderEl}

            {/* Compact Single-Row Requirement Tab Strip (Clean Flex Flow inside Workspace Sheet) */}
            <div
              role="tablist"
              aria-label={activeRequirement.title}
              className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/45 px-3.5 no-scrollbar"
            >
              {requirementConversations.map((tab, idx) => {
                if (!('id' in tab)) {
                  return (
                    <button
                      key="group"
                      type="button"
                      role="tab"
                      data-testid="req-group-chat-tab"
                      aria-selected={activeReqTabKind === 'group_chat'}
                      title={t('req.groupChat.tabTooltip')}
                      onClick={() => onSelectRequirementGroupChatTab?.()}
                      className={`relative flex h-8 shrink-0 items-center gap-1.5 border-b-[1.5px] px-2 text-caption transition-colors ${
                        activeReqTabKind === 'group_chat'
                          ? 'border-[var(--accent)] font-medium text-[var(--accent-ink)]'
                          : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                      }`}
                    >
                      <Users
                        strokeWidth={activeReqTabKind === 'group_chat' ? 1.8 : 1.5}
                        className={`size-3.5 shrink-0 ${
                          activeReqTabKind === 'group_chat' ? 'text-[var(--accent-ink)]' : ''
                        }`}
                      />
                      <span>{t('req.groupChat.tabTitle')}</span>
                      <RequirementSessionStatus tab={tab} />
                      <RequirementUnread count={tab.unread} mention={requirementGroupHasMentionAlert} />
                      <SessionTime at={tab.lastMessageAt} />
                    </button>
                  )
                }
                const isActive = activeReqTabKind === 'session' && tab.id === session?.id
                const isEditing = editingReqTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={`group relative flex h-8 shrink-0 items-center gap-1 border-b-[1.5px] px-2 text-caption transition-colors ${
                      isActive
                        ? 'border-[var(--accent)] font-medium text-[var(--accent-ink)]'
                        : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {isEditing ? (
                      <input
                        autoFocus
                        value={reqTabDraftTitle}
                        onChange={(e) => setReqTabDraftTitle(e.target.value)}
                        onBlur={commitReqTabRename}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitReqTabRename()
                          if (e.key === 'Escape') setEditingReqTabId(null)
                        }}
                        className="w-28 rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-caption text-[var(--ink-primary)] focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        title={isActive ? t('chat.header.renameTitle') : tab.title}
                        onClick={() => {
                          if (!isActive) {
                            onSelectRequirementTab?.(tab.id)
                            return
                          }
                          setEditingReqTabId(tab.id)
                          setReqTabDraftTitle(tab.title)
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <span className="max-w-[148px] truncate">
                          {tab.title || `${t('req.workbench.tabPrefix')} ${(tab.tabOrder ?? idx) + 1}`}
                        </span>
                        <RequirementSessionStatus tab={tab} />
                        <RequirementUnread count={unreadRepliesBySessionId?.[tab.id]} />
                        <SessionTime at={tab.lastMessageAt} />
                      </button>
                    )}
                    {!isEditing && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          void onDeleteRequirementTab?.(tab.id)
                        }}
                        title={t('sidebar.deleteChat')}
                        aria-label={t('sidebar.deleteChat')}
                        className="rounded p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-hover)] hover:text-rose-600 group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <Trash2 strokeWidth={1.5} className="size-3" />
                      </button>
                    )}
                  </div>
                )
              })}

              {onCreateRequirementTab && (
                <button
                  type="button"
                  data-testid="req-new-tab-btn"
                  onClick={() => void onCreateRequirementTab()}
                  title={t('req.workbench.newTab')}
                  aria-label={t('req.workbench.newTab')}
                  className="ml-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <Plus strokeWidth={1.5} className="size-3.5" />
                </button>
              )}
            </div>

            {/* Slim Notice Strip (ONLY on Session tabs — Group Chat tab renders interactive cards inline) */}
            {activeReqTabKind === 'session' && pendingChangeNotifications.length > 0 ? (
              <ContractChangeBanner
                requirement={activeRequirement}
                myStage={myStage}
                currentUserId={currentUserId}
                notifications={pendingChangeNotifications}
                stageContext={requirementStageContext}
                onGoToGroupChat={onSelectRequirementGroupChatTab}
                onIgnore={onIgnoreContractChange}
              />
            ) : null}
          </>
        )
      })() : (() => {
        const normalHeaderEl = (
          <header
            className={
              renderHeaderInHull
                ? `chat-header tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] w-full shrink-0 items-center justify-between gap-2 border-b-0 bg-[var(--bg-rail)] pr-3 ${headerLeftPadClass}`
                : `chat-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-2 pr-3 transition-[background-color,border-color] duration-200 ease-[var(--ease-editorial)] ${headerLeftPadClass} ${
                    messages.length === 0
                      ? launchpadScrollP >= 0.04
                        ? 'studio-header-frosted absolute inset-x-0 top-0 z-[45] border-b'
                        : 'absolute inset-x-0 top-0 z-[45] border-b border-transparent bg-transparent'
                      : 'border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]'
                  }`
            }
          >
            {/* Left: Breadcrumb + Unified Folder / Open-In Trigger */}
            <div className="titlebar-no-drag flex min-w-0 items-center gap-1.5">
              {/* Project / Workspace Inline Breadcrumb (Read-Only Context) */}
              {activeProject ? (
                <>
                  <button
                    type="button"
                    onClick={() => onEditProject(activeProject)}
                    title={
                      activeProject.instructions
                        ? t('chat.header.projectInstructionsActive', {
                            preview: activeProject.instructions.slice(0, 80)
                          })
                        : t('chat.header.projectSettings')
                    }
                    className="hidden sm:inline-flex min-w-0 max-w-[140px] shrink items-center gap-1.5 rounded-lg px-1.5 py-1 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <span className="truncate">{activeProject.name}</span>
                  </button>
                  <span className="hidden sm:inline shrink-0 text-[var(--ink-muted)]/50">/</span>
                </>
              ) : workspacePath ? (
                <>
                  <span
                    title={workspacePath}
                    className="hidden sm:inline-flex min-w-0 max-w-[140px] shrink items-center rounded-lg px-1.5 py-1 font-mono text-caption text-[var(--ink-muted)]"
                  >
                    <span className="truncate">{basename(workspacePath)}</span>
                  </span>
                  <span className="hidden sm:inline shrink-0 text-[var(--ink-muted)]/50">/</span>
                </>
              ) : null}

              {editingTitle ? (
                <input
                  autoFocus
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void commitTitle()
                    if (e.key === 'Escape') setEditingTitle(false)
                  }}
                  className="w-44 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-0.5 text-body-sm font-medium text-[var(--ink-primary)] outline-none"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (!session) return
                    setTitleDraft(session.title)
                    setEditingTitle(true)
                  }}
                  className="min-w-0 max-w-[220px] shrink truncate rounded-lg px-1.5 py-1 text-body-sm font-semibold text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  title={t('chat.header.renameTitle')}
                >
                  {session?.title || t('common.newChat')}
                </button>
              )}
            </div>

            {/* Right Header Controls — Clean Borderless `···` Overflow */}
            <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
              {sessionActions}
            </div>
          </header>
        )

        return renderHeaderInHull && collapsedHeaderPortalTarget
          ? createPortal(normalHeaderEl, collapsedHeaderPortalTarget)
          : normalHeaderEl
      })()}

      {/* Keep the conversation and its draft mounted while reviewing files. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={onReviewHost} className="git-review-host peer/review absolute inset-0 z-10 empty:hidden" />
        <div className="flex min-h-0 flex-1 flex-col peer-[:not(:empty)]/review:invisible">
      {!inGroupChat && session && <GoalBar session={session} send={onSendMessage} />}
      {/* Live Plan / Todo Checklist Card */}
      {!inGroupChat && session && planSteps.length > 0 && <PlanCard steps={planSteps}
        onReview={() => setReviewPlan({ sessionId: session.id, steps: planSteps })} />}

      {/* Conversation Body + Collapsible Right-Docked Requirement Inspector Drawer */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">

        {/* Main Message Timeline / Embedded Requirement Group Chat / Welcome and shortcuts */}
        {showGroupChat ? (
          requirementGroupChatPane
        ) : !session || messages.length === 0 ? (
            <InkStage
              onScrollProgress={setLaunchpadScrollP}
              shortcuts={
                <div className="flex w-full max-w-[760px] flex-col items-start">
                  <h2 className="font-display text-[clamp(1.85rem,3.2vw,2.65rem)] leading-[1.08] font-semibold tracking-[-0.035em] text-[var(--ink-primary)]">
                    {t('chat.launchpad.deckTitle')}
                  </h2>
                  <div className="workbench-shortcuts studio-popover mt-7 grid w-full grid-cols-1 divide-y divide-[var(--border-hairline)] overflow-hidden rounded-2xl sm:grid-cols-2 [&>*:only-child]:col-span-full sm:divide-y-0 sm:[&>*:nth-child(even)]:border-l sm:[&>*:nth-child(n+3)]:border-t [&>*]:border-[var(--border-hairline)]">
                    {[
                      ...(isEnterpriseSpace ? [{
                        id: 'board',
                        title: t('chat.launchpad.openBoard'),
                        desc: t('chat.launchpad.openBoardDesc'),
                        icon: Kanban,
                        onClick: () => onNavigateView?.('board')
                      }] : []),
                      {
                        id: 'engines',
                        title: t('chat.launchpad.openSettings'),
                        desc: t('chat.launchpad.openSettingsDesc'),
                        icon: Settings,
                        onClick: () => onOpenSettingsProviders?.()
                      }
                    ].map((deckItem) => {
                      const DeckIcon = deckItem.icon
                      return (
                        <button
                          key={deckItem.id}
                          type="button"
                          onClick={deckItem.onClick}
                          className="group/deck flex items-start justify-between gap-4 p-5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2.5">
                              <DeckIcon
                                strokeWidth={1.65}
                                className="size-4 shrink-0 text-[var(--accent-ink)]"
                              />
                              <span className="font-display text-title-sm font-semibold tracking-[-0.015em] text-[var(--ink-primary)]">
                                {deckItem.title}
                              </span>
                            </div>
                            <p className="mt-1.5 text-body-sm leading-relaxed text-[var(--ink-secondary)]">
                              {deckItem.desc}
                            </p>
                          </div>
                          <ArrowUpRight
                            strokeWidth={1.6}
                            className="mt-0.5 size-4 shrink-0 text-[var(--ink-muted)] transition-colors group-hover/deck:text-[var(--accent-ink)]"
                          />
                        </button>
                      )
                    })}
                  </div>
                </div>
              }
            >
              <div className="welcome-content flex w-full max-w-[680px] flex-col items-center">
                <div
                  className="animate-hero-item flex flex-col items-center text-center"
                  style={{ '--stagger-i': 0 } as React.CSSProperties}
                >
                  <h1 className="font-display text-[clamp(1.625rem,2.6vw,2.125rem)] leading-[1.18] font-semibold tracking-[-0.03em] text-[var(--ink-primary)]">
                    {activeRequirement?.title || t('chat.welcome.greeting')}
                  </h1>
                  {activeRequirement && activeRequirementStage ? (
                    <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                      <span className="font-mono text-caption text-[var(--ink-muted)]">
                        {activeRequirement.code} · {activeRequirementStage.name}
                        {activeRequirementStage.assigneeDisplayName
                          ? ` · ${activeRequirementStage.assigneeDisplayName}`
                          : ''}
                      </span>
                      <MyStatusPill
                        status={activeRequirementStage.status}
                        hasPendingChange={Boolean(stageChange)}
                        pendingKind={stageChange?.kind ?? null}
                        hasUpstreamHandoff={
                          activeRequirementStage.id === requirementPerspective?.primaryStage?.id
                            ? requirementPerspective.hasUpstreamHandoff
                            : false
                        }
                        variant="badge"
                      />
                    </div>
                  ) : (
                    <p className={`mt-2 max-w-[580px] text-balance text-center text-body-sm leading-relaxed text-[var(--ink-muted)] ${activeProject || workspacePath ? 'welcome-context' : 'welcome-hint'}`}>
                      {activeProject && workspacePath
                        ? `${activeProject.name} · ${basename(workspacePath)}`
                        : activeProject
                          ? activeProject.instructions
                            ? `${activeProject.name} · ${t('chat.welcome.subtitleWithProject')}`
                            : activeProject.name
                          : workspacePath
                            ? `TBoat · ${basename(workspacePath)}`
                            : t('chat.welcome.subtitleDefault')}
                    </p>
                  )}
                </div>

                <div
                  className="welcome-composer animate-hero-item mt-6 w-full"
                  style={{ '--stagger-i': 1 } as React.CSSProperties}
                >
                  {composerNode}
                </div>

                <div
                  className="starter-prompts animate-hero-item mt-4 flex max-w-full flex-wrap items-center justify-center gap-2"
                  style={{ '--stagger-i': 2 } as React.CSSProperties}
                >
                  {STARTER_PROMPT_SPECS.map((card) => {
                    const Icon = card.icon
                    const title = t(card.titleKey)
                    const prompt = t(card.promptKey)
                    return (
                      <button
                        key={card.id}
                        type="button"
                        title={prompt}
                        onClick={() => void handleSubmit(prompt)}
                        className="studio-pill-action studio-press inline-flex items-center gap-2 rounded-[10px] px-3.5 py-2 text-body-sm font-medium text-[var(--ink-primary)]"
                      >
                        <Icon className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                        <span>{title}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </InkStage>
        ) : (
        <>
          <MessageTimeline
            key={session.id}
            sessionId={session.id}
            messages={messages}
            scrollPositions={scrollPositions}
            autoScroll={settings.autoScrollToBottom}
            jumpMessage={jumpMessage}
            widthClass={chatMaxWidthClass}
          >
            {messageRows}

            {activeRequirement && session?.requirementId === activeRequirement.id && currentUserId && (
              <WorkflowSuggestions
                key={`${currentUserId}:${activeRequirement.id}:${session.id}`}
                requirement={activeRequirement}
                sessionId={session.id}
                userId={currentUserId}
                busy={isRunning || isWaitingApproval}
                onApplied={onWorkflowSuggestionApplied}
                onOpenTarget={onOpenSuggestionTarget}
              />
            )}
            {session?.lastError ? (
              <div className="animate-fade-up border-s-2 border-rose-500/60 bg-rose-500/5 px-3.5 py-3 text-caption leading-relaxed text-rose-600 dark:text-rose-400">
                <div className="font-medium">{t('chat.error.title')}</div>
                <div className="mt-1">{session.lastError}</div>
              </div>
            ) : null}
          </MessageTimeline>

        {/* Bottom Studio Composer */}
        <div className="shrink-0 px-6 pt-2 pb-4">{composerNode}</div>
      </>
      )}
        </div>

        {activeRequirement &&
          activeRequirementStage &&
          requirementInspector &&
          requirementDrawerOpen && (
            <aside
              data-testid="requirement-inspector-drawer"
              className="requirement-details flex h-full w-[clamp(340px,26vw,400px)] shrink-0 flex-col overflow-hidden border-l border-[var(--border-hairline)] bg-[var(--bg-canvas)]"
            >
              <RequirementInspectorPanel
                key={activeRequirement.id + ':' + activeRequirementStage.id}
                {...requirementInspector}
                onClose={() => onRequirementDrawerOpenChange?.(false)}
              />
            </aside>
          )}
      </div>

        </div>
      </div>

      {!inGroupChat && reviewPlan && session?.id === reviewPlan.sessionId && (
        <PlanReview steps={reviewPlan.steps} proposal={reviewPlan.proposal} planning={activePerm === 'plan'}
          busy={isRunning || isWaitingApproval} onClose={() => setReviewPlan(null)} onDraft={appendToDraft}
          onExecute={async text => {
            if (activePerm === 'plan') {
              await onSwitchConfig({ permissionMode: 'ask' })
              const current = await window.tboat.agent.getSession(session.id)
              if (current?.permissionMode !== 'ask' || lastSessionIdRef.current !== session.id) return false
            }
            return await onSendMessage({ text }) !== false
          }} />
      )}
      {!inGroupChat && rewindTarget && session?.id === rewindTarget.sessionId && (
        <RewindDialog sessionId={session.id} messageId={rewindTarget.msg.id}
          text={rewindTarget.msg.text || ''} onRewind={onRewindSession} onClose={() => setRewindTarget(null)} />
      )}
      {/* Image Lightbox Modal */}
      <MotionModal
        open={Boolean(lightboxImage)}
        onClose={() => setLightboxImage(null)}
        variant="lightbox"
        panelClassName="studio-popover flex max-h-[90vh] max-w-[88vw] flex-col overflow-hidden rounded-2xl"
      >
        {shownLightbox && (
          <>
            <div className="flex items-center justify-between gap-4 border-b border-[var(--border-hairline)] px-4 py-2.5">
              <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                {shownLightbox.generatedSessionId ? t('chat.image.generated') : shownLightbox.name}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {shownLightbox.generatedSessionId && (
                  <SaveImageButton sessionId={shownLightbox.generatedSessionId} filePath={shownLightbox.path} />
                )}
                {shownLightbox.path && (
                  <button
                    type="button"
                    onClick={() => void window.tboat?.workspace.openInFinder(shownLightbox.path)}
                    className="studio-press inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    <ExternalLink strokeWidth={1.5} className="size-3" />
                    {t('chat.lightbox.revealInFinder')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLightboxImage(null)}
                  className="studio-press rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-4" />
                </button>
              </div>
            </div>
            <div className="overflow-auto bg-black/20 p-4">
              {shownLightbox.previewDataUrl ? (
                <img
                  src={shownLightbox.previewDataUrl}
                  alt={shownLightbox.name}
                  className="max-h-[76vh] max-w-full rounded-lg object-contain"
                />
              ) : (
                <div className="p-8 text-caption text-[var(--ink-muted)]">
                  {t('chat.lightbox.cannotPreview')}
                </div>
              )}
            </div>
          </>
        )}
      </MotionModal>
    </div>
  )
}
