import type { Message } from '@tboat/protocol'

type ChatMessage = Pick<Message,
  'sessionId' | 'seq' | 'authorType' | 'authorUserId' | 'createdAt' | 'messageKind' |
  'cardPayload' | 'transitionPayload' | 'mentionTargets'
> & { metadata?: Message['metadata'] }

function isPlainChat(message: ChatMessage): boolean {
  return message.authorType === 'human' && (!message.messageKind || message.messageKind === 'chat') &&
    !message.cardPayload && !message.transitionPayload && !message.metadata?.replyTo
}

// A bot mention closes the current group. A later message starts a new question,
// even when it arrives while the previous answer is still streaming.
export function continuesChatGroup(previous: ChatMessage, next: ChatMessage): boolean {
  if (!isPlainChat(previous) || !isPlainChat(next) || previous.sessionId !== next.sessionId ||
      !previous.authorUserId || previous.authorUserId !== next.authorUserId ||
      previous.metadata?.botMentioned || previous.mentionTargets?.some(target => target.kind === 'bot')) return false
  if (previous.seq != null && next.seq != null && next.seq !== previous.seq + 1) return false
  const gap = Date.parse(next.createdAt) - Date.parse(previous.createdAt)
  return gap >= 0 && gap <= 60_000
}
