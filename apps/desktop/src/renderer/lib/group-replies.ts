import { continuesChatGroup } from '../../shared/group-chat'
import type { ServerMessage } from './utils'

export function botTriggerId(message: ServerMessage): string | undefined {
  const id = message.metadata?.replyToMessageId ?? message.botAction?.replyToMessageId
  return typeof id === 'string' ? id : undefined
}

// Only the view is threaded. The original sequence still drives sync, history and unread cursors.
export function groupChatThreads(messages: ServerMessage[]) {
  const roots: { message: ServerMessage; replies: ServerMessage[] }[] = []
  const prompts = new Map<string, (typeof roots)[number]>()
  for (const message of messages) {
    const id = message.authorType === 'agent' ? botTriggerId(message) : undefined
    const parent = id && prompts.get(id)
    if (parent && parent.message.sessionId === message.sessionId &&
        parent.message.authorUserId === message.invokedByUserId) {
      parent.replies.push(message)
      continue
    }
    // Keep the reply visible when its prompt is outside the loaded history window.
    const row = { message, replies: [] as ServerMessage[] }
    if (message.authorType === 'human') prompts.set(message.id, row)
    roots.push(row)
  }

  // Attach replies by their real trigger first. Only then combine adjacent human
  // messages so each retains its own ID for quoting, highlights and navigation.
  const threads: { message: ServerMessage; parts: ServerMessage[]; replies: ServerMessage[] }[] = []
  for (const row of roots) {
    const thread = threads.at(-1)
    if (thread && !thread.replies.length && continuesChatGroup(thread.parts.at(-1)!, row.message)) {
      thread.parts.push(row.message)
      thread.replies = row.replies
    } else {
      threads.push({ ...row, parts: [row.message] })
    }
  }
  return threads
}
