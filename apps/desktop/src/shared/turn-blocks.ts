import type { LocalMessage, LocalMessageBlock, LocalSession } from './types.js'

// Messages added during generation are stored inside the ongoing reply.
export function lastMessageAt(messages: readonly LocalMessage[]): string | null {
  const last = messages.at(-1)
  return last?.corrections?.at(-1)?.createdAt ?? last?.createdAt ?? null
}

// A queued prompt can start after a later correction. Its position belongs to
// the time the user sent it, even after the agent takes it out of the queue.
export function lastUserMessageAt({ messages, queuedMessages }: Pick<LocalSession, 'messages' | 'queuedMessages'>) {
  let latest: string | null = null
  for (let i = queuedMessages.length - 1; i >= 0; i--) {
    const item = queuedMessages[i]!
    if (!item.automated) {
      latest = item.createdAt
      break
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    const correction = message.corrections?.at(-1)
    const input = correction ?? (message.role === 'user' && !message.automated ? message : null)
    if (!input) continue
    const sentAt = input.queuedAt ?? input.createdAt
    if (!latest || sentAt > latest) latest = sentAt
    if (!input.queuedAt) break
  }
  return latest
}

export function sessionMessageSummary(session: LocalSession) {
  return {
    lastMessageAt: lastMessageAt(session.messages),
    lastUserMessageAt: lastUserMessageAt(session),
    hasPendingPrompt: session.messages.some(messageHasPendingPrompt)
  }
}

export interface TurnBlockPartition {
  /** Whether the turn is settled (no active streaming, running tools, open thinking, or pending user prompts) */
  settled: boolean
  /** Whether intermediate process blocks should be collapsed behind a single Orca-style 1-line summary */
  shouldFoldProcess: boolean
  /** Intermediate process blocks (thinking, intermediate narration text, tool calls, resolved prompts) */
  processBlocks: LocalMessageBlock[]
  /** Trailing blocks displayed directly outside the fold (final conclusion text, pending approvals/questions) */
  finalBlocks: LocalMessageBlock[]
}

function isPendingPromptBlock(block: LocalMessageBlock): boolean {
  return (
    (block.type === 'approval' || block.type === 'ask_question') &&
    block.status === 'pending'
  )
}

export function isBlockingPrompt(block: LocalMessageBlock): boolean {
  return isPendingPromptBlock(block) && !(block.type === 'ask_question' && block.asyncItemId)
}

export function messageHasPendingPrompt(
  message: Pick<LocalMessage, 'blocks' | 'subagents'>
): boolean {
  return (
    message.blocks.some(isPendingPromptBlock) ||
    Boolean(
      message.subagents?.some(
        (agent) =>
          (agent.pendingApprovalCount ?? 0) > 0 ||
          (agent.pendingQuestionCount ?? 0) > 0 ||
          agent.blocks?.some(isPendingPromptBlock)
      )
    )
  )
}

export function messageHasBlockingPrompt(
  message: Pick<LocalMessage, 'blocks' | 'subagents'>
): boolean {
  return (
    message.blocks.some(isBlockingPrompt) ||
    Boolean(message.subagents?.some((agent) => agent.blocks?.some(isBlockingPrompt)))
  )
}

function isFoldableProcessBlock(block: LocalMessageBlock): boolean {
  if (block.type === 'text') return block.commentary === true
  if (block.type === 'thinking' || block.type === 'tool_call') return true
  if (block.type === 'approval' || block.type === 'ask_question') {
    return block.status !== 'pending'
  }
  return false
}

export function isRunningOrPendingBlock(block: LocalMessageBlock): boolean {
  if (block.type === 'tool_call' || block.type === 'generated_image') return block.status === 'running'
  if (block.type === 'thinking') return !block.done
  return isBlockingPrompt(block)
}

/**
 * Splits an assistant turn's blocks into:
 * - `processBlocks`: all thinking, intermediate narration text, tool calls, and resolved prompts
 *   up through the last foldable process block before any pending user prompt.
 * - `finalBlocks`: trailing conclusion text and any pending approval/question cards that must stay visible.
 *
 * Folding rule:
 * - While a turn is still running (or has running tools, open thinking, or pending user prompts),
 *   `shouldFoldProcess` stays `false` so intermediate narration text remains visible in-flow
 *   (consecutive tool calls still group compactly via `ToolActivityGroup`).
 * - Once the turn is settled AND has produced trailing conclusion text, `shouldFoldProcess`
 *   becomes `true` to collapse intermediate narration + tools behind a single 1-line summary.
 *
 * File changes (`file_change`) are excluded because they render in `FileChangeStrip`.
 * Pending approvals/questions are NEVER hidden inside the fold.
 */
export function splitTurnProcessAndConclusion(
  blocks: readonly LocalMessageBlock[],
  isTurnRunning: boolean
): TurnBlockPartition {
  const contentBlocks = blocks.filter((b) => {
    if (b.type === 'file_change') return false
    if (b.type === 'text' && !b.text.trim()) return false
    return true
  })

  const settled = !isTurnRunning && !contentBlocks.some(isRunningOrPendingBlock)

  // Never fold pending user prompts (approvals / questions) or text introducing them
  const firstPendingIdx = contentBlocks.findIndex(isPendingPromptBlock)
  const searchEnd = firstPendingIdx === -1 ? contentBlocks.length - 1 : firstPendingIdx - 1

  let lastProcessIdx = -1
  for (let i = searchEnd; i >= 0; i -= 1) {
    if (isFoldableProcessBlock(contentBlocks[i]!)) {
      lastProcessIdx = i
      break
    }
  }

  if (lastProcessIdx === -1) {
    return {
      settled,
      shouldFoldProcess: false,
      processBlocks: [],
      finalBlocks: contentBlocks
    }
  }

  const processBlocks = contentBlocks.slice(0, lastProcessIdx + 1)
  const finalBlocks = contentBlocks.slice(lastProcessIdx + 1)
  const hasConclusionText = finalBlocks.some((b) => b.type === 'text' && Boolean(b.text.trim()))

  // Avoid double-wrapping when the entire process is already a single collapsed thinking or tool line
  const isSingleAlreadyCollapsedItem =
    processBlocks.length === 1 &&
    (processBlocks[0]!.type === 'thinking' || processBlocks[0]!.type === 'tool_call')

  const shouldFoldProcess = settled && hasConclusionText && !isSingleAlreadyCollapsedItem
  // An image remains part of the answer even when another tool runs after it.
  if (shouldFoldProcess) {
    const images = processBlocks.filter(b => b.type === 'generated_image')
    if (images.length) return {
      settled, shouldFoldProcess,
      processBlocks: processBlocks.filter(b => b.type !== 'generated_image'),
      finalBlocks: [...images, ...finalBlocks]
    }
  }
  return { settled, shouldFoldProcess, processBlocks, finalBlocks }
}

export function extractConclusionMarkdown(blocks: readonly LocalMessageBlock[]): string {
  const { finalBlocks } = splitTurnProcessAndConclusion(blocks, false)
  const conclusionText = finalBlocks
    .filter((b): b is Extract<LocalMessageBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n')
  if (conclusionText) return conclusionText
  return blocks
    .filter((b): b is Extract<LocalMessageBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')
}
