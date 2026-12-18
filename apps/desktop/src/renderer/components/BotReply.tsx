import { agentName } from '@tboat/protocol'
import React from 'react'
import { Bot, Loader2 } from 'lucide-react'
import type { FileLinkHandler } from '../../shared/file-link'
import type { AgentKind, ApprovalDecision, LocalMessageBlock } from '../../shared/types'
import { useI18n } from '../i18n'
import { formatDurationMs, formatShortTime, type ServerMessage } from '../lib/utils'
import { AssistantReplyBlocks, groupReply } from './AssistantReplyBlocks'
import { RichMarkdown } from './RichMarkdown'

export type ApprovalBlock = Extract<LocalMessageBlock, { type: 'approval' }>

interface BotReplyProps {
  botDisplayName: string
  agentType?: AgentKind | null
  message?: ServerMessage
  blocks?: LocalMessageBlock[]
  durationMs?: number | null
  showUsageMetrics?: boolean
  running?: boolean
  compact?: boolean
  highlighted?: boolean
  replyAction?: React.ReactNode
  pendingApproval?: ApprovalBlock | null
  onRespondApproval?: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onFileLink?: FileLinkHandler
  onRevealBrowser?: () => void
  children?: React.ReactNode
}

export function BotReplies({ parentId, children }: { parentId: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div data-replies-for={parentId} role="group" className="group-bot-replies">
      {children}
    </div>
  )
}

export function BotReply({
  botDisplayName,
  agentType,
  message,
  blocks = [],
  durationMs,
  showUsageMetrics,
  running = false,
  compact = false,
  highlighted,
  replyAction,
  pendingApproval,
  onRespondApproval,
  onFileLink,
  onRevealBrowser,
  children
}: BotReplyProps): React.JSX.Element {
  const { t } = useI18n()
  const agent = message?.agentKind ?? agentType
  const engine = agent ? agentName(agent) : null
  const name = message?.invokedByDisplayName
  const details = [engine, name && t('req.groupChat.botRequestedBy', { name }), message?.seq && `#${message.seq}`]
    .filter(Boolean).join(' · ')

  // Keep private process blocks and approvals available only on the invoking client.
  let body: React.ReactNode = null
  let showProgress = running
  if (onRespondApproval && (blocks.length || pendingApproval)) {
    const content = [...blocks]
    if (message) content.push({ type: 'text', id: message.id, text: message.content })
    else if (pendingApproval && !blocks.some(b => b.type === 'approval' && b.approvalId === pendingApproval.approvalId)) {
      content.push(pendingApproval)
    }
    // This header owns the total duration. An active tool already has its own progress indicator.
    const grouped = groupReply({ blocks: content }, running)
    showProgress = grouped.showProgress
    body = (
      <AssistantReplyBlocks
        items={grouped.items}
        showProgress={false}
        onRespondApproval={onRespondApproval}
        onFileLink={onFileLink}
        onRevealBrowser={onRevealBrowser}
      />
    )
  } else if (message) {
    body = <RichMarkdown content={message.content} compact={compact} onFileLink={onFileLink}
      className={compact ? 'max-h-48 overflow-y-auto' : ''} />
  }

  return (
    <div data-message-id={message?.id} data-testid={running ? 'bot-live-turn-card' : undefined}>
      <div className={`min-w-0 text-[var(--ink-primary)] ${highlighted ? 'rounded-lg bg-[var(--accent-soft)] ring-4 ring-[var(--accent-soft)]' : ''}`}>
        <div title={details} className="flex min-h-6 items-center gap-2 text-caption text-[var(--ink-muted)]">
          <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)]">
            <Bot strokeWidth={1.7} className="size-3.5" />
          </span>
          <span className="truncate font-medium text-[var(--ink-primary)]">{botDisplayName}</span>
          {showProgress && (
            <span role="status" className="inline-flex shrink-0 items-center gap-1.5">
              <Loader2 aria-hidden strokeWidth={1.6} className="size-3.5 motion-safe:animate-spin" />
              <span className="tboat-shimmer-text">{t('req.groupChat.botRunning')}</span>
            </span>
          )}
          {message && <time dateTime={message.createdAt} className="shrink-0 text-micro tabular-nums">{formatShortTime(message.createdAt)}</time>}
          {showUsageMetrics && durationMs && durationMs > 0 ? <span className="text-micro">{formatDurationMs(durationMs)}</span> : null}
          {replyAction}
        </div>
        {(body || children) && <div className="mt-1 min-w-0 pl-8">{body}{children}</div>}
      </div>
    </div>
  )
}
