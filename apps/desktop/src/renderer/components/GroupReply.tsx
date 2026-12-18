import React, { useCallback, useMemo, useState } from 'react'
import { Reply, X } from 'lucide-react'
import { groupReplyReference, REQUIREMENT_BOT_HANDLE, type GroupReplyReference } from '@tboat/protocol'
import { useI18n } from '../i18n'
import { hasGroupMention, tokenizeGroupMessageMentions } from '../lib/group-mentions'
import { formatShortTime, type ServerMessage, type ServerSessionMember } from '../lib/utils'
import { CollapsibleMessageText } from './CollapsibleMessageText'

function Quote({ target, onJump }: { target: GroupReplyReference; onJump?: () => void }) {
  const { t } = useI18n()
  const author = target.authorDisplayName ||
    (target.authorType === 'agent' ? t('req.groupChat.botName') : t('req.groupChat.memberFallback'))
  const content = (
    <>
      <span className="max-w-[40%] shrink-0 truncate font-medium text-[var(--ink-secondary)]">{author}</span>
      <span className="truncate">{target.content}</span>
    </>
  )
  const style = 'flex min-w-0 max-w-full items-center gap-2 border-s-2 border-[var(--border-strong)] ps-2 text-start text-caption text-[var(--ink-muted)]'
  return onJump ? (
    <button type="button" onClick={onJump} title={target.content}
      className={`${style} hover:border-[var(--accent)] hover:text-[var(--ink-primary)]`}>
      {content}
    </button>
  ) : <div className={style} title={target.content}>{content}</div>
}

export function GroupMessageLines({
  parts, members, botHandle, currentUserId, highlightId, replyAction, compact
}: {
  parts: ServerMessage[]
  members: ServerSessionMember[]
  botHandle?: string | null
  currentUserId?: string | null
  highlightId?: string | null
  replyAction: (message: ServerMessage) => React.ReactNode
  compact?: boolean
}) {
  return parts.map((part, index) => {
    const segments = tokenizeGroupMessageMentions(part.content, {
      members, botHandle, currentUserId, mentionTargets: part.mentionTargets
    })
    const title = [part.seq && `#${part.seq}`, part.authorDisplayName, formatShortTime(part.createdAt)].filter(Boolean).join(' · ')
    const Text = currentUserId && part.authorType === 'human' && part.authorUserId === currentUserId
      ? CollapsibleMessageText : React.Fragment
    // The first line already owns the group's header and reply button.
    return (
      <div key={part.id} data-message-id={index ? part.id : undefined}
        className={`flex min-w-0 items-start gap-1.5 ${index || compact ? 'mt-1' : ''}`}>
        <div title={title} className={`min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] ${compact
          ? 'text-caption leading-relaxed text-[var(--ink-primary)]' : 'text-body'} ${highlightId === part.id
          ? 'rounded-lg bg-[var(--accent-soft)] ring-4 ring-[var(--accent-soft)]' : ''}`}>
          <Text>
            {segments.map((seg, i) =>
              seg.kind === 'mention_me' ? (
                <span key={i} className={compact
                  ? 'mx-0.5 inline-flex items-center rounded bg-amber-500/22 px-1 font-semibold text-amber-900 dark:text-amber-200'
                  : 'rounded bg-[var(--accent-soft)] px-1 py-0.5 font-semibold text-[var(--accent-ink)]'}>
                  {seg.text}
                </span>
              ) : seg.kind === 'mention_user' || seg.kind === 'mention_bot' ? (
                <span key={i} className="font-medium text-[var(--accent-ink)]">{seg.text}</span>
              ) : (
                <React.Fragment key={i}>{seg.text}</React.Fragment>
              )
            )}
          </Text>
        </div>
        {index > 0 && replyAction(part)}
      </div>
    )
  })
}

interface ReplyDraft {
  text: string
  target: GroupReplyReference | null
  authorId?: string
  addedToken?: string
}

const emptyDraft: ReplyDraft = { text: '', target: null }

function withoutAddedMention({ text, addedToken }: ReplyDraft): string {
  if (!addedToken) return text
  if (text === addedToken) return ''
  return text.startsWith(`${addedToken} `) ? text.slice(addedToken.length + 1) : text
}

export function useGroupReply(
  canReply: boolean,
  messages: readonly ServerMessage[],
  stream: React.RefObject<HTMLDivElement | null>,
  composer: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>,
  currentUserId: string | null,
  members: readonly ServerSessionMember[]
) {
  const { t } = useI18n()
  const [state, setState] = useState(emptyDraft)
  const { target } = state
  const loaded = useMemo(() => new Set(messages.map(m => m.id)), [messages])
  const setText = useCallback((update: React.SetStateAction<string>) => {
    setState(previous => {
      const text = typeof update === 'function' ? update(previous.text) : update
      if (text === previous.text) return previous
      const token = previous.addedToken
      const addedToken = token && (text === token || text.startsWith(`${token} `)) ? token : undefined
      return { ...previous, text, addedToken }
    })
  }, [])
  const clear = useCallback(() => setState(emptyDraft), [])
  const cancel = useCallback(() => {
    setState(previous => previous.target ? { text: withoutAddedMention(previous), target: null } : previous)
  }, [])

  function select(message: ServerMessage | null) {
    if (!message) {
      cancel()
    } else {
      // Agent messages also carry the invoking user's ID, including our own.
      const authorId = message.authorType === 'human' && message.authorUserId !== currentUserId
        ? message.authorUserId ?? undefined : undefined
      const handle = message.authorType === 'agent' ? REQUIREMENT_BOT_HANDLE
        : authorId ? (members.find(member => member.userId === authorId)?.displayName || message.authorDisplayName)?.trim()
        : undefined
      const token = handle && `@${handle}`
      const body = withoutAddedMention(state)
      const addedToken = token && !hasGroupMention(body, token) ? token : undefined
      setState({
        text: addedToken ? `${addedToken} ${body}` : body,
        target: groupReplyReference(message),
        authorId,
        addedToken
      })
    }
    composer.current?.focus({ preventScroll: true })
  }

  function action(message: ServerMessage) {
    if (!canReply) return null
    return (
      <button type="button" title={t('chat.question.reply')} aria-label={t('chat.question.reply')}
        onClick={() => select(message)} className="group-reply-action studio-action -my-1 size-6 shrink-0 p-0">
        <Reply strokeWidth={1.7} className="size-3.5 rtl:rotate-180" />
      </button>
    )
  }

  function quote(message: ServerMessage) {
    const original = message.metadata?.replyTo
    if (!original) return null
    const jump = () => {
      const row = stream.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(original.id)}"]`)
      row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      row?.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'transparent' }], 1400)
    }
    return (
      <div className="mb-1 max-w-[min(100%,30rem)]">
        <Quote target={original} onJump={loaded.has(original.id) ? jump : undefined} />
      </div>
    )
  }

  const draft = target && canReply && (
    <div className="flex min-w-0 items-center gap-2">
      <Reply aria-hidden strokeWidth={1.7} className="size-3.5 shrink-0 text-[var(--ink-muted)] rtl:rotate-180" />
      <Quote target={target} />
      <button type="button" onClick={() => select(null)} title={t('common.cancel')} aria-label={t('common.cancel')}
        className="studio-action ms-auto size-6 shrink-0 p-0">
        <X strokeWidth={1.7} className="size-3.5" />
      </button>
    </div>
  )
  return { target, authorId: state.authorId, text: state.text, setText, clear, cancel,
    restore: () => setState(state), select, action, quote, draft }
}
