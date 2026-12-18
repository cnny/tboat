import { agentName } from '@tboat/protocol'
import React, { useEffect, useMemo, useState } from 'react'
import {
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileDiff,
  FilePenLine,
  FileText,
  Globe,
  Loader2,
  Monitor,
  Search,
  ShieldCheck,
  ShieldQuestion,
  ShieldX,
  Sparkles,
  Terminal,
  Wrench
} from 'lucide-react'
import type {
  AgentKind,
  ApprovalDecision,
  ApprovalOption,
  ExtractedKnowledgeItem,
  GeneratedImageBlock,
  LocalMessage,
  LocalMessageBlock
} from '../../shared/types'
import type { FileLinkHandler } from '../../shared/file-link'
import { parseExtractedKnowledgeFromToolOutput } from '../../shared/knowledge-extraction'
import { isRunningOrPendingBlock } from '../../shared/turn-blocks'
import { useI18n } from '../i18n'
import {
  aggregateFileChangeBlocks,
  basename,
  formatDurationMs,
  formatShortTime,
  formatToolDuration,
  formatToolInputRawDisplay,
  formatToolOutputDisplay,
  getKnowledgeMutationKey,
  parseToolInputEntries,
  splitTurnProcessAndConclusion,
  summarizeToolActivity,
  summarizeToolRun,
  type AggregatedFileChange,
  type AggregatedFileChangesResult,
  type ToolActivityCategory
} from '../lib/utils'
export {
  aggregateFileChangeBlocks,
  type AggregatedFileChange,
  type AggregatedFileChangesResult
}
import { EngineIcon } from './BrandMark'
import { MotionCollapse } from './Motion'
import { QuestionSummary } from './QuestionPanel'
import { RichMarkdown } from './RichMarkdown'

export function AssistantReplyHeader({
  agent,
  createdAt,
  durationMs,
  children
}: {
  agent?: AgentKind | null
  createdAt?: string
  durationMs?: number | null
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-caption tabular-nums text-[var(--ink-muted)]">
      {agent && (
        <>
          <EngineIcon kind={agent} size={15} />
          <span className="font-medium text-[var(--ink-primary)]">
            {agentName(agent)}
          </span>
        </>
      )}
      {children}
      {createdAt && <><span>·</span><span>{formatShortTime(createdAt)}</span></>}
      {durationMs && durationMs > 0 ? (
        <>
          <span>·</span>
          <span className="inline-flex items-center gap-0.5 font-mono tabular-nums">
            <Clock strokeWidth={1.5} className="size-2.5" />
            {formatDurationMs(durationMs)}
          </span>
        </>
      ) : null}
    </div>
  )
}

function ThinkingBlockView({
  block,
  expandByDefault = false
}: {
  block: Extract<LocalMessageBlock, { type: 'thinking' }>
  expandByDefault?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(expandByDefault)

  useEffect(() => {
    setExpanded(expandByDefault)
  }, [expandByDefault])

  const hasText = Boolean(block.text.trim())

  return (
    <div className="my-1 min-w-0">
      <button
        type="button"
        disabled={!hasText}
        aria-expanded={hasText ? expanded : undefined}
        onClick={() => hasText && setExpanded((v) => !v)}
        className="group/reasoning flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 text-left text-body-sm leading-relaxed focus-visible:outline-none disabled:cursor-default"
      >
        {!block.done ? (
          <Loader2
            strokeWidth={1.5}
            className="size-3.5 shrink-0 animate-spin text-[var(--ink-muted)]"
          />
        ) : (
          <Brain strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
        )}
        <span
          className={`min-w-0 truncate transition-colors ${
            !block.done
              ? 'animate-pulse text-[var(--ink-primary)] motion-reduce:animate-none'
              : 'text-[var(--ink-muted)] group-hover/reasoning:text-[var(--ink-primary)]'
          }`}
        >
          {block.done ? t('chat.thinking.done') : t('chat.thinking.inProgress')}
        </span>
        {hasText ? (
          <ChevronRight
            strokeWidth={1.5}
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              expanded
                ? 'rotate-90 opacity-80'
                : 'opacity-0 group-hover/reasoning:opacity-80'
            }`}
          />
        ) : null}
      </button>
      <MotionCollapse open={expanded && hasText} unmountOnExit>
        <div className="mt-0.5 ml-[7px] max-h-80 overflow-y-auto border-l border-[var(--border-hairline)] pl-[13px] py-0.5 text-caption leading-relaxed whitespace-pre-wrap text-[var(--ink-muted)]">
          {block.text}
        </div>
      </MotionCollapse>
    </div>
  )
}

function ToolCategoryIcon({
  category,
  className = 'text-[var(--ink-muted)]'
}: {
  category: ToolActivityCategory
  className?: string
}): React.JSX.Element {
  const cls = `size-3.5 shrink-0 ${className}`
  switch (category) {
    case 'browser':
      return <Globe strokeWidth={1.5} className={cls} />
    case 'computer':
      return <Monitor strokeWidth={1.5} className={cls} />
    case 'command':
      return <Terminal strokeWidth={1.5} className={cls} />
    case 'read':
      return <FileText strokeWidth={1.5} className={cls} />
    case 'edit':
      return <FilePenLine strokeWidth={1.5} className={cls} />
    case 'search':
      return <Search strokeWidth={1.5} className={cls} />
    case 'skill':
      return <Sparkles strokeWidth={1.5} className={cls} />
    case 'subagent':
      return <Bot strokeWidth={1.5} className={cls} />
    default:
      return <Wrench strokeWidth={1.5} className={cls} />
  }
}

// Orca-style Borderless Tool Activity Line (Single icon, muted verb + primary target, hover-revealed chevron, subtle code surface only when expanded)
function ToolActivityRow({
  block,
  expandByDefault = false,
  onUndoExtractedKnowledge,
  onViewExtractedKnowledge,
  canUndoExtractedKnowledge,
  undoneKnowledgeKeys
}: {
  block: Extract<LocalMessageBlock, { type: 'tool_call' }>
  expandByDefault?: boolean
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const [expanded, setExpanded] = useState(expandByDefault)
  const [undoBusy, setUndoBusy] = useState(false)
  const [localUndone, setLocalUndone] = useState(false)

  useEffect(() => {
    setExpanded(expandByDefault)
  }, [expandByDefault])

  const { verb, target, category } = summarizeToolActivity(
    block.name,
    block.title,
    block.kind,
    block.input
  )
  const inputEntries = useMemo(() => parseToolInputEntries(block.input), [block.input])
  const rawInputDisplay = useMemo(
    () => (inputEntries ? '' : formatToolInputRawDisplay(block.input)),
    [block.input, inputEntries]
  )
  const formattedOutput = useMemo(
    () => formatToolOutputDisplay(block.output, block.status === 'failed'),
    [block.output, block.status]
  )
  const savedKnowledge = useMemo(
    () => (block.status === 'completed' ? parseExtractedKnowledgeFromToolOutput(block.output) : null),
    [block.status, block.output]
  )
  const savedKnowledgeKey = savedKnowledge ? getKnowledgeMutationKey(savedKnowledge) : ''
  const undone = Boolean(
    localUndone ||
      savedKnowledge?.undone ||
      (savedKnowledgeKey && undoneKnowledgeKeys?.[savedKnowledgeKey])
  )
  const canUndoSavedKnowledge = Boolean(
    savedKnowledge &&
      savedKnowledge.undoable !== false &&
      onUndoExtractedKnowledge &&
      (!canUndoExtractedKnowledge || canUndoExtractedKnowledge(savedKnowledge))
  )
  const hasDetails = Boolean(inputEntries?.length || rawInputDisplay || formattedOutput)
  const durationLabel = formatToolDuration(block.durationMs)
  const failed = block.status === 'failed'
  const hideCommandVerb = category === 'command' && Boolean(target)
  const inlineErrorPreview =
    !expanded && failed && !target && formattedOutput ? formattedOutput.split('\n')[0] : ''

  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => hasDetails && setExpanded((v) => !v)}
          className={`group/tool-line flex min-h-[26px] min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left text-body-sm leading-relaxed focus-visible:outline-none ${
            hasDetails ? 'cursor-pointer' : 'cursor-default'
          }`}
        >
        {block.status === 'running' ? (
          <Loader2
            strokeWidth={1.5}
            className="size-3.5 shrink-0 animate-spin text-[var(--ink-muted)]"
          />
        ) : (
          <ToolCategoryIcon
            category={category}
            className={
              failed
                ? 'text-rose-500/80 dark:text-rose-400/85'
                : 'text-[var(--ink-muted)]'
            }
          />
        )}

        {hideCommandVerb ? (
          <span className="sr-only">{verb} </span>
        ) : (
          <span
            className={`transition-colors group-hover/tool-line:text-[var(--ink-primary)] ${
              target || inlineErrorPreview ? 'shrink-0' : 'min-w-0 truncate'
            } ${
              failed && !target && !inlineErrorPreview
                ? 'text-rose-600/85 dark:text-rose-400/90'
                : 'text-[var(--ink-muted)]'
            }`}
          >
            {block.kind === 'image_generation' && block.status === 'running' ? t('chat.image.generating') : verb}
          </span>
        )}

        {target ? (
          <span
            title={target}
            className={`min-w-0 truncate text-[var(--ink-primary)] transition-colors ${
              category === 'command' || category === 'read' || category === 'edit'
                ? 'font-mono text-caption'
                : ''
            }`}
          >
            {target}
          </span>
        ) : inlineErrorPreview ? (
          <span
            title={inlineErrorPreview}
            className="min-w-0 truncate text-caption text-rose-600/80 dark:text-rose-400/85"
          >
            {inlineErrorPreview}
          </span>
        ) : null}

        {savedKnowledge?.scope === 'project' && savedKnowledge.projectName ? (
          <span
            title={savedKnowledge.projectName}
            className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro text-[var(--ink-secondary)]"
          >
            {savedKnowledge.projectName}
          </span>
        ) : null}

        <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-caption tabular-nums text-[var(--ink-muted)]">
          {durationLabel ? <span>{durationLabel}</span> : null}
          {hasDetails ? (
            <ChevronRight
              strokeWidth={1.5}
              className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                expanded
                  ? 'rotate-90 opacity-85'
                  : 'opacity-0 group-hover/tool-line:opacity-80'
              }`}
            />
          ) : null}
        </span>
      </button>

      {savedKnowledge && (onViewExtractedKnowledge || canUndoSavedKnowledge || undone) ? (
        <span className="flex shrink-0 items-center gap-1 text-micro">
          {onViewExtractedKnowledge && !undone ? (
            <button
              type="button"
              onClick={() => onViewExtractedKnowledge(savedKnowledge)}
              className="studio-press rounded px-1.5 py-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              {zh ? '查看' : 'View'}
            </button>
          ) : null}
          {undone ? (
            <span className="px-1 text-[var(--ink-muted)]">{zh ? '已撤销' : 'Undone'}</span>
          ) : canUndoSavedKnowledge ? (
            <button
              type="button"
              disabled={undoBusy}
              onClick={() => {
                if (!onUndoExtractedKnowledge) return
                setUndoBusy(true)
                void onUndoExtractedKnowledge(savedKnowledge)
                  .then((ok) => {
                    if (ok) setLocalUndone(true)
                  })
                  .finally(() => setUndoBusy(false))
              }}
              className="studio-press rounded px-1.5 py-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500 disabled:opacity-40"
            >
              {zh ? '撤销' : 'Undo'}
            </button>
          ) : null}
        </span>
      ) : null}
      </div>

      {hasDetails && (
        <MotionCollapse open={expanded} unmountOnExit>
          <div className="studio-inset my-1 ml-5 divide-y divide-[var(--border-hairline)]">
            {inputEntries ? (
              <div className="max-h-48 overflow-y-auto px-2.5 py-2 font-mono text-micro leading-relaxed">
                <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
                  {inputEntries.map((entry) => (
                    <React.Fragment key={entry.key}>
                      <dt className="select-none text-[var(--ink-muted)]">{entry.key}</dt>
                      <dd className="min-w-0 break-all whitespace-pre-wrap text-[var(--ink-primary)]">
                        {entry.value}
                      </dd>
                    </React.Fragment>
                  ))}
                </dl>
              </div>
            ) : rawInputDisplay ? (
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-micro leading-relaxed text-[var(--ink-primary)]">
                {rawInputDisplay}
              </pre>
            ) : null}

            {formattedOutput ? (
              <pre
                className={`max-h-64 overflow-y-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-micro leading-relaxed ${
                  failed
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-[var(--ink-secondary)]'
                }`}
              >
                {formattedOutput.slice(0, failed ? 1600 : 4000)}
              </pre>
            ) : null}
          </div>
        </MotionCollapse>
      )}
    </div>
  )
}

type ToolCallBlock = Extract<LocalMessageBlock, { type: 'tool_call' }>
type GroupedRenderItem =
  | { kind: 'tool_group'; id: string; blocks: ToolCallBlock[] }
  | { kind: 'correction'; message: LocalMessage }
  | { kind: 'process'; blocks: LocalMessageBlock[]; durationMs?: number | null }
  | { kind: 'file_changes'; blocks: Extract<LocalMessageBlock, { type: 'file_change' }>[] }
  | { kind: 'single'; block: LocalMessageBlock }

function groupMessageBlocks(blocks: LocalMessageBlock[]): GroupedRenderItem[] {
  const out: GroupedRenderItem[] = []
  let currentTools: ToolCallBlock[] = []
  const flushTools = () => {
    if (currentTools.length === 0) return
    out.push({
      kind: 'tool_group',
      id: `tg-${currentTools[0].id}`,
      blocks: currentTools
    })
    currentTools = []
  }
  for (const b of blocks) {
    if (b.type === 'tool_call') {
      currentTools.push(b)
    } else {
      flushTools()
      out.push({ kind: 'single', block: b })
    }
  }
  flushTools()
  return out
}

export function groupReply(
  msg: Pick<LocalMessage, 'blocks' | 'corrections' | 'durationMs'>,
  isActiveTurn: boolean
) {
  const items: GroupedRenderItem[] = []
  // A progress update can be the last visible text while the turn keeps running.
  const showProgress = isActiveTurn && !msg.blocks.some(isRunningOrPendingBlock)
  let settled = true
  // Fold and group only within each stretch of the reply, never across a user message.
  const appendSection = (blocks: LocalMessageBlock[]) => {
    const part = splitTurnProcessAndConclusion(blocks, isActiveTurn)
    settled &&= part.settled
    if (part.shouldFoldProcess) {
      items.push({ kind: 'process', blocks: part.processBlocks, durationMs: msg.corrections?.length ? undefined : msg.durationMs })
    }
    const fileChanges = blocks.filter(b => b.type === 'file_change')
    if (fileChanges.length) items.push({ kind: 'file_changes', blocks: fileChanges })
    const visible = part.shouldFoldProcess ? part.finalBlocks : [...part.processBlocks, ...part.finalBlocks]
    items.push(...groupMessageBlocks(visible))
  }

  const corrections = msg.corrections ?? []
  if (!corrections.length) {
    appendSection(msg.blocks)
    return { items, settled, showProgress }
  }

  let section: LocalMessageBlock[] = []
  const insert = (message: LocalMessage) => {
    appendSection(section)
    section = []
    items.push({ kind: 'correction', message })
  }
  for (const c of corrections) {
    if (c.correctionPosition?.blockId === null) insert(c)
  }
  for (const block of msg.blocks) {
    const inputs = corrections.filter(c => c.correctionPosition?.blockId === block.id)
    if (block.type === 'text' && inputs.length) {
      let offset = 0
      for (const input of inputs) {
        const end = input.correctionPosition?.textOffset ?? block.text.length
        section.push({ ...block, id: input.id + '-before', text: block.text.slice(offset, end) })
        insert(input)
        offset = end
      }
      if (offset < block.text.length) section.push({ ...block, text: block.text.slice(offset) })
    } else {
      section.push(block)
      inputs.forEach(insert)
    }
  }
  appendSection(section)
  // Older sessions only recorded the input, without a position in the reply.
  for (const message of corrections) {
    if (!message.correctionPosition) items.push({ kind: 'correction', message })
  }
  return { items, settled, showProgress }
}

// Orca-style Borderless Tool Run (Prose summary line + single left vertical hairline rail when expanded)
function ToolActivityGroup({
  blocks,
  expandByDefault = false,
  onRevealBrowser,
  onUndoExtractedKnowledge,
  onViewExtractedKnowledge,
  canUndoExtractedKnowledge,
  undoneKnowledgeKeys
}: {
  blocks: ToolCallBlock[]
  expandByDefault?: boolean
  onRevealBrowser?: () => void
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const hasRunning = blocks.some((b) => b.status === 'running')
  const failedCount = blocks.filter((b) => b.status === 'failed').length
  const allFailed = failedCount === blocks.length && blocks.length > 0
  const [open, setOpen] = useState(expandByDefault)

  useEffect(() => {
    setOpen(expandByDefault)
  }, [expandByDefault])

  const runSummary = useMemo(
    () => summarizeToolRun(blocks, hasRunning),
    [blocks, hasRunning, locale]
  )

  const showBrowserButton = runSummary.hasBrowser && onRevealBrowser ? (
    <button
      type="button"
      onClick={onRevealBrowser}
      className="flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-caption text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
    >
      <Globe strokeWidth={1.5} className="size-3.5" />
      <span>{t('chat.tools.showBrowser')}</span>
    </button>
  ) : null

  // Single tool call: render directly on canvas as a borderless line (no card box, no redundant wrapper header)
  if (blocks.length === 1) {
    return (
      <div className="my-1 flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <ToolActivityRow
            block={blocks[0]}
            expandByDefault={expandByDefault}
            onUndoExtractedKnowledge={onUndoExtractedKnowledge}
            onViewExtractedKnowledge={onViewExtractedKnowledge}
            canUndoExtractedKnowledge={canUndoExtractedKnowledge}
            undoneKnowledgeKeys={undoneKnowledgeKeys}
          />
        </div>
        {showBrowserButton}
      </div>
    )
  }

  return (
    <div className="my-1 min-w-0">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="group/tool-run flex min-h-[26px] min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left text-body-sm leading-relaxed focus-visible:outline-none"
        >
          <span className="shrink-0">
            {hasRunning && !open ? (
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin text-[var(--ink-muted)]" />
            ) : (
              <ToolCategoryIcon
                category={runSummary.dominantCategory}
                className={
                  allFailed
                    ? 'text-rose-500/80 dark:text-rose-400/85'
                    : 'text-[var(--ink-muted)]'
                }
              />
            )}
          </span>

          <span
            className={`min-w-0 truncate transition-colors ${
              hasRunning && runSummary.latestLabel
                ? 'max-w-[65%] shrink-0 text-[var(--ink-secondary)] group-hover/tool-run:text-[var(--ink-primary)]'
                : 'text-[var(--ink-muted)] group-hover/tool-run:text-[var(--ink-primary)]'
            }`}
          >
            {runSummary.summary}
          </span>

          {hasRunning && runSummary.latestLabel ? (
            <span
              title={runSummary.latestLabel}
              className="min-w-0 flex-1 truncate font-mono text-caption text-[var(--ink-muted)]/80"
            >
              {runSummary.latestLabel}
            </span>
          ) : null}

          {failedCount > 0 ? (
            <span className="shrink-0 text-caption tabular-nums text-rose-600/80 transition-colors dark:text-rose-400/85">
              · {t('chat.tools.failedCount', { count: failedCount })}
            </span>
          ) : null}

          {!hasRunning && failedCount === 0 ? (
            <Check strokeWidth={1.75} className="size-3 shrink-0 text-[var(--ink-muted)]" />
          ) : null}

          <ChevronRight
            strokeWidth={1.5}
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              open
                ? 'rotate-90 opacity-85'
                : 'opacity-0 group-hover/tool-run:opacity-80'
            }`}
          />
        </button>

        {showBrowserButton}
      </div>

      <MotionCollapse open={open} unmountOnExit>
        <div className="relative ml-[7px] mt-0.5 space-y-0.5 border-l border-[var(--border-hairline)] pl-[13px]">
          {blocks.map((b) => (
            <ToolActivityRow
              key={b.id}
              block={b}
              expandByDefault={expandByDefault}
              onUndoExtractedKnowledge={onUndoExtractedKnowledge}
              onViewExtractedKnowledge={onViewExtractedKnowledge}
              canUndoExtractedKnowledge={canUndoExtractedKnowledge}
              undoneKnowledgeKeys={undoneKnowledgeKeys}
            />
          ))}
        </div>
      </MotionCollapse>
    </div>
  )
}

function ApprovalCard({
  block,
  onRespond
}: {
  block: Extract<LocalMessageBlock, { type: 'approval' }>
  onRespond: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [submitting, setSubmitting] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const handleDecision = async (decision: ApprovalDecision): Promise<void> => {
    setSubmitting(true)
    try {
      await onRespond(block.approvalId, decision)
    } finally {
      setSubmitting(false)
    }
  }

  const title = block.title || t('chat.approval.defaultTitle')
  const target = block.command || block.filePath
  const summary = block.summary !== block.command && block.summary !== block.filePath
    ? block.summary
    : null
  const details = (
    <div className="space-y-2 text-body-sm leading-5 text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
      {summary && <p className="whitespace-pre-wrap">{summary}</p>}
      {block.command && (
        <div className="flex items-start gap-2">
          <Terminal aria-hidden strokeWidth={1.7} className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <pre dir="ltr" className="min-w-0 font-mono text-caption leading-5 whitespace-pre-wrap text-[var(--ink-primary)]">
            {block.command}
          </pre>
        </div>
      )}
      {block.filePath && (
        <div className="flex items-start gap-2 text-caption leading-5">
          <FileText aria-hidden strokeWidth={1.7} className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="min-w-0 break-all">{t('chat.approval.affectedFile', { path: block.filePath })}</span>
        </div>
      )}
    </div>
  )

  if (block.status !== 'pending') {
    const approved = block.status === 'approved'
    const StatusIcon = approved ? ShieldCheck : ShieldX
    const hasDetails = Boolean(summary || target)
    const showTarget = target && !expanded

    return (
      <div className="my-1 min-w-0">
        <button
          type="button"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => setExpanded((open) => !open)}
          className="group/approval flex min-h-6 w-full min-w-0 items-center gap-2 rounded-md py-0.5 text-start text-body-sm text-[var(--ink-muted)] transition-colors enabled:hover:text-[var(--ink-primary)] disabled:cursor-default"
        >
          <span className={`inline-flex shrink-0 items-center gap-1.5 font-medium ${approved
            ? 'text-emerald-700 dark:text-emerald-400'
            : 'text-rose-700 dark:text-rose-400'}`}>
            <StatusIcon aria-hidden strokeWidth={1.75} className="size-3.5" />
            {approved ? t('chat.approval.approved') : t('chat.approval.denied')}
          </span>
          <span className={showTarget ? 'min-w-0 truncate font-mono text-caption' : 'min-w-0 [overflow-wrap:anywhere]'}>
            {showTarget ? target : title}
          </span>
          {hasDetails && (
            <ChevronRight aria-hidden strokeWidth={1.6}
              className={`size-3.5 shrink-0 opacity-65 transition-transform group-hover/approval:opacity-100 ${expanded ? 'rotate-90' : ''}`} />
          )}
        </button>
        <MotionCollapse open={expanded} unmountOnExit>
          <div className="ms-5 pt-1 pb-1.5">{details}</div>
        </MotionCollapse>
      </div>
    )
  }

  const options: ApprovalOption[] = block.options?.length ? block.options : [
    { optionId: 'allow_once', kind: 'allow_once', label: t('chat.approval.allowOnce') },
    { optionId: 'allow_always', kind: 'allow_always', label: t('chat.approval.allowSession') },
    { optionId: 'deny', kind: 'reject_once', label: t('chat.approval.deny') }
  ]

  return (
    <div className="animate-fade-up my-2 min-w-0 space-y-2 rounded-xl border border-[var(--border-control)]/70 bg-[var(--bg-elevated)]/90 px-3.5 py-3">
      <div className="flex items-start gap-2 text-body font-semibold leading-5 text-[var(--ink-primary)]">
        <ShieldQuestion aria-hidden strokeWidth={1.75} className="mt-0.5 size-4 shrink-0 text-[var(--accent-ink)]" />
        <span className="text-pretty [overflow-wrap:anywhere]">{title}</span>
      </div>
      {details}
      <div className="@container flex flex-wrap items-center gap-1.5 pt-1">
        {options.map((option) => {
          const style = option.kind === 'allow_once'
            ? 'studio-primary'
            : option.kind === 'allow_always'
              ? 'border border-[var(--border-control)]'
              : 'ms-auto enabled:hover:bg-rose-500/10 enabled:hover:text-rose-700 dark:enabled:hover:text-rose-300'
          return (
            <button
              key={option.optionId}
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision(option.optionId)}
              className={`studio-action h-auto min-h-8 rounded-lg px-3 py-1 text-body-sm font-medium [overflow-wrap:anywhere] @max-[15rem]:px-1.5 @max-[15rem]:text-caption ${style}`}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function FileChangeStrip({
  blocks,
  onInspectFile
}: {
  blocks: Array<Extract<LocalMessageBlock, { type: 'file_change' }>>
  onInspectFile: (filePath: string) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { files, uniqueCount, additions, deletions } = useMemo(
    () => aggregateFileChangeBlocks(blocks),
    [blocks]
  )
  if (files.length === 0) return null

  return (
    <div className="my-2 flex flex-wrap items-center gap-2 py-1 text-caption">
      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
        <FileDiff strokeWidth={1.5} className="size-3.5 text-[var(--accent-ink)]" />
        {uniqueCount === 1
          ? t('chat.fileChange.countOne')
          : t('chat.fileChange.count', { count: uniqueCount })}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {files.map((change) => (
          <button
            key={change.id}
            type="button"
            onClick={() => onInspectFile(change.path)}
            title={
              change.editCount > 1
                ? t('chat.fileChange.pathWithEdits', { path: change.path, count: change.editCount })
                : change.path
            }
            className="studio-action studio-action-sm inline-flex max-w-[220px] items-center gap-1 font-mono"
          >
            <span className="min-w-0 truncate">{basename(change.path)}</span>
            {change.editCount > 1 && (
              <span className="shrink-0 text-micro tabular-nums text-[var(--ink-muted)]">
                {t('chat.fileChange.editBadge', { count: change.editCount })}
              </span>
            )}
          </button>
        ))}
      </div>
      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 font-mono text-micro font-medium tabular-nums">
        {additions > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{additions}</span>}
        {deletions > 0 && <span className="text-rose-600 dark:text-rose-400">-{deletions}</span>}
      </span>
    </div>
  )
}

function TurnProcessFold({
  blocks,
  durationMs,
  isLive = false,
  expandByDefault = false,
  onFileLink,
  onRespondApproval,
  onRevealBrowser,
  onUndoExtractedKnowledge,
  onViewExtractedKnowledge,
  canUndoExtractedKnowledge,
  undoneKnowledgeKeys
}: {
  blocks: LocalMessageBlock[]
  durationMs?: number | null
  isLive?: boolean
  expandByDefault?: boolean
  onFileLink?: FileLinkHandler
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onRevealBrowser?: () => void
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const [open, setOpen] = useState(expandByDefault)

  useEffect(() => {
    setOpen(expandByDefault)
  }, [expandByDefault])

  const toolCalls = useMemo(
    () => blocks.filter((b): b is ToolCallBlock => b.type === 'tool_call'),
    [blocks]
  )
  const hasRunningTool = useMemo(
    () => toolCalls.some((b) => b.status === 'running'),
    [toolCalls]
  )
  const hasActiveThinking = useMemo(
    () => blocks.some((b) => b.type === 'thinking' && !b.done),
    [blocks]
  )
  const isProcessLive = isLive || hasRunningTool || hasActiveThinking
  const failedCount = useMemo(
    () => toolCalls.filter((b) => b.status === 'failed').length,
    [toolCalls]
  )
  const allToolsFailed = toolCalls.length > 0 && failedCount === toolCalls.length
  const runSummary = useMemo(
    () => summarizeToolRun(toolCalls, isProcessLive),
    [toolCalls, isProcessLive, locale]
  )

  const livePreview = useMemo(() => {
    if (!isProcessLive || toolCalls.length === 0) return ''
    const activeTool =
      [...toolCalls].reverse().find((b) => b.status === 'running') ??
      toolCalls[toolCalls.length - 1]
    if (!activeTool) return ''
    const info = summarizeToolActivity(
      activeTool.name,
      activeTool.title,
      activeTool.kind,
      activeTool.input
    )
    return info.target || info.verb
  }, [isProcessLive, toolCalls, locale])

  const durationText = isProcessLive ? null : formatDurationMs(durationMs)
  const workedLabel = durationText
    ? t('chat.process.workedFor', { duration: durationText })
    : ''

  const headline = isProcessLive
    ? runSummary.summary || t('chat.thinking.inProgress')
    : workedLabel && runSummary.summary
      ? `${workedLabel} · ${runSummary.summary}`
      : workedLabel || runSummary.summary || t('chat.process.view')

  const leadingIcon =
    toolCalls.length > 0 ? (
      <ToolCategoryIcon
        category={runSummary.dominantCategory}
        className={
          allToolsFailed
            ? 'text-rose-500/80 dark:text-rose-400/85'
            : 'text-[var(--ink-muted)]'
        }
      />
    ) : isProcessLive ? (
      <Loader2 strokeWidth={1.5} className="size-3.5 shrink-0 animate-spin text-[var(--ink-muted)]" />
    ) : (
      <Brain strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
    )

  return (
    <div className="mb-2 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="studio-action group/turn-fold max-w-full min-w-0 justify-start text-left leading-snug"
        >
          <span className="shrink-0">{leadingIcon}</span>
          <span
            className={`min-w-0 truncate tabular-nums ${
              livePreview ? 'max-w-[65%] shrink-0 text-[var(--ink-secondary)] group-hover/turn-fold:text-[var(--ink-primary)]' : ''
            }`}
          >
            {headline}
          </span>
          {livePreview ? (
            <span
              title={livePreview}
              className="min-w-0 flex-1 truncate font-mono text-micro text-[var(--ink-muted)]"
            >
              {livePreview}
            </span>
          ) : null}
          {failedCount > 0 ? (
            <span className="shrink-0 text-micro tabular-nums text-rose-600/85 dark:text-rose-400/90">
              · {t('chat.tools.failedCount', { count: failedCount })}
            </span>
          ) : null}
          <ChevronDown
            strokeWidth={1.5}
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-[transform,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/turn-fold:text-[var(--ink-primary)] ${
              open ? 'rotate-180 text-[var(--ink-primary)]' : ''
            }`}
          />
        </button>

        {runSummary.hasBrowser && onRevealBrowser ? (
          <button
            type="button"
            onClick={onRevealBrowser}
            className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-caption text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <Globe strokeWidth={1.5} className="size-3.5" />
            <span>{t('chat.tools.showBrowser')}</span>
          </button>
        ) : null}
      </div>

      <MotionCollapse open={open} unmountOnExit>
        <div className="relative ml-[7px] mt-1 mb-1 space-y-1 border-l border-[var(--border-hairline)] pl-[13px]">
          {blocks.map((block) => {
            if (block.type === 'thinking') {
              return (
                <ThinkingBlockView
                  key={block.id}
                  block={block}
                  expandByDefault={expandByDefault}
                />
              )
            }
            if (block.type === 'tool_call') {
              return (
                <ToolActivityRow
                  key={block.id}
                  block={block}
                  expandByDefault={expandByDefault}
                  onUndoExtractedKnowledge={onUndoExtractedKnowledge}
                  onViewExtractedKnowledge={onViewExtractedKnowledge}
                  canUndoExtractedKnowledge={canUndoExtractedKnowledge}
                  undoneKnowledgeKeys={undoneKnowledgeKeys}
                />
              )
            }
            if (block.type === 'text') {
              return (
                <div
                  key={block.id}
                  className="py-0.5 text-caption leading-relaxed text-[var(--ink-secondary)] opacity-80"
                >
                  <RichMarkdown content={block.text} onFileLink={onFileLink} />
                </div>
              )
            }
            if (block.type === 'approval') {
              return (
                <ApprovalCard
                  key={block.id}
                  block={block}
                  onRespond={onRespondApproval}
                />
              )
            }
            if (block.type === 'ask_question') {
              return <QuestionSummary key={block.id} block={block} />
            }
            return null
          })}
        </div>
      </MotionCollapse>
    </div>
  )
}

interface AssistantReplyBlocksProps {
  items: GroupedRenderItem[]
  showProgress: boolean
  reserveProgressSpace?: boolean
  expandThinkingByDefault?: boolean
  expandToolsByDefault?: boolean
  onRespondApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onFileLink?: FileLinkHandler
  onInspectFile?: (path: string) => void
  renderCorrection?: (message: LocalMessage) => React.ReactNode
  renderImage?: (block: GeneratedImageBlock) => React.ReactNode
  onRevealBrowser?: () => void
  onUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => Promise<boolean>
  onViewExtractedKnowledge?: (item: ExtractedKnowledgeItem) => void
  canUndoExtractedKnowledge?: (item: ExtractedKnowledgeItem) => boolean
  undoneKnowledgeKeys?: Record<string, boolean>
}

export function AssistantReplyBlocks({
  items,
  showProgress,
  reserveProgressSpace = false,
  expandThinkingByDefault = false,
  expandToolsByDefault = false,
  onRespondApproval,
  onFileLink,
  onInspectFile,
  renderCorrection,
  renderImage,
  ...toolActions
}: AssistantReplyBlocksProps): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="space-y-1.5">
      {items.map((item) => {
        if (item.kind === 'file_changes') {
          return onInspectFile && (
            <FileChangeStrip
              key={`files-${item.blocks[0].id}`}
              blocks={item.blocks}
              onInspectFile={onInspectFile}
            />
          )
        }
        if (item.kind === 'correction') return renderCorrection?.(item.message)
        if (item.kind === 'process') {
          return (
            <TurnProcessFold
              key={`process-${item.blocks[0].id}`}
              blocks={item.blocks}
              durationMs={item.durationMs}
              expandByDefault={expandToolsByDefault}
              onFileLink={onFileLink}
              onRespondApproval={onRespondApproval}
              {...toolActions}
            />
          )
        }
        if (item.kind === 'tool_group') {
          return (
            <ToolActivityGroup
              key={item.id}
              blocks={item.blocks}
              expandByDefault={expandToolsByDefault}
              {...toolActions}
            />
          )
        }
        const block = item.block
        if (block.type === 'thinking') {
          return <ThinkingBlockView key={block.id} block={block} expandByDefault={expandThinkingByDefault} />
        }
        if (block.type === 'approval') {
          return <ApprovalCard key={block.id} block={block} onRespond={onRespondApproval} />
        }
        if (block.type === 'ask_question') {
          return <QuestionSummary key={block.id} block={block} />
        }
        if (block.type === 'generated_image') return renderImage?.(block)
        if (block.type === 'text') {
          return <RichMarkdown key={block.id} content={block.text} onFileLink={onFileLink} />
        }
        return null
      })}
      {/* Inline tool and thinking indicators replace the label without moving the timeline. */}
      {(showProgress || reserveProgressSpace) && (
        <div role="status" className="animate-fade-up box-content flex min-h-[1lh] items-center gap-2 py-2 text-caption text-[var(--ink-muted)]">
          {showProgress && (
            <>
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin text-[var(--ink-secondary)]" />
              <span className="tboat-shimmer-text font-medium">
                {t(items.length ? 'statusBar.running' : 'chat.message.thinkingStart')}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  )
}
