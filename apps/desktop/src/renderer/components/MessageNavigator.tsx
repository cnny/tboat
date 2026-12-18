import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown } from 'lucide-react'
import { useI18n } from '../i18n'

const messageInset = 24

export function isAtBottom(stream: HTMLDivElement): boolean {
  return stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2
}

// Layout offsets ignore the entrance animation. A mid-reply input also has the reply as an offset parent.
function messageTop(row: HTMLElement, stream: HTMLElement): number {
  const boundary = stream.offsetParent
  let top = row.offsetTop - stream.offsetTop
  for (let parent = row.offsetParent; parent instanceof HTMLElement && parent !== boundary; parent = parent.offsetParent) {
    top += parent.offsetTop
  }
  return top
}

interface MessageNavigatorProps {
  streamRef: React.RefObject<HTMLDivElement | null>
  messages: readonly unknown[]
}

export function MessageNavigator({ streamRef, messages }: MessageNavigatorProps): React.JSX.Element {
  const { t } = useI18n()
  const railRef = useRef<HTMLElement>(null)
  const pointerY = useRef<number | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [targets, setTargets] = useState<HTMLElement[]>([])
  const [active, setActive] = useState(0)
  const [preview, setPreview] = useState<{ index: number; center: number } | null>(null)
  const selected = useRef<{ row: HTMLElement; scrollTop: number } | null>(null)

  useLayoutEffect(() => {
    const stream = streamRef.current!
    // Read the rendered order, including inputs inserted partway through an assistant reply.
    const rows = Array.from(stream.querySelectorAll<HTMLElement>('[data-nav-preview]'))
    setTargets(rows)

    const sync = () => {
      const bottom = isAtBottom(stream)
      setAtBottom(bottom)
      if (rows.length < 2) return
      // Several short messages near the end can share the same clamped scroll position.
      if (selected.current?.scrollTop === stream.scrollTop && selected.current.row.isConnected) return
      selected.current = null
      if (bottom) {
        setActive(rows.length - 1)
        return
      }
      const top = stream.scrollTop + messageInset
      let low = 0
      let high = rows.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if (messageTop(rows[mid], stream) <= top) low = mid + 1
        else high = mid
      }
      setActive(Math.max(0, low - 1))
    }

    const observer = new ResizeObserver(sync)
    observer.observe(stream)
    if (stream.firstElementChild) observer.observe(stream.firstElementChild)
    stream.addEventListener('scroll', sync)
    sync()
    return () => {
      observer.disconnect()
      stream.removeEventListener('scroll', sync)
    }
  }, [streamRef, messages])

  useLayoutEffect(() => {
    const rail = railRef.current
    const mark = rail?.children[active]
    if (!rail || !mark) return
    // The composer can reduce the space for markers without changing the current message.
    const observer = new ResizeObserver(() => mark.scrollIntoView({ block: 'nearest' }))
    observer.observe(rail)
    return () => observer.disconnect()
  }, [active, targets.length])

  function showPreview(index: number) {
    const rail = railRef.current!
    const mark = rail.children[index] as HTMLButtonElement | undefined
    if (!mark) return setPreview(null)
    const center = mark.offsetTop + mark.offsetHeight / 2 - rail.scrollTop
    if (preview?.index !== index || preview.center !== center) setPreview({ index, center })
  }

  function followPointer(rail: HTMLElement) {
    // The rail can scroll under a stationary pointer in a long conversation.
    if (pointerY.current === null) return
    const y = pointerY.current - rail.getBoundingClientRect().top + rail.scrollTop
    showPreview(Math.floor(y / rail.firstElementChild!.clientHeight))
  }

  function jump(row: HTMLElement, index: number) {
    const stream = streamRef.current!
    stream.scrollTop = messageTop(row, stream) - messageInset
    selected.current = { row, scrollTop: stream.scrollTop }
    setActive(index)
    row.animate([{ backgroundColor: 'var(--bg-hover)' }, { backgroundColor: 'transparent' }], { duration: 1200 })
  }

  const row = preview && targets[preview.index]
  const author = row?.dataset.navAuthor
  const prompt = row?.dataset.navPreview
  // Session replies follow prompts and contain mid-turn inputs. Group replies are threaded in the same row.
  const answer = row?.closest<HTMLElement>('[data-nav-reply]')?.dataset.navReply
    ?? row?.nextElementSibling?.getAttribute('data-nav-reply')

  const rail = targets.length >= 2 && (
    <div className="pointer-events-none absolute inset-x-0 top-1/2 z-10 flex max-h-[calc(100%-104px)] -translate-y-1/2" dir="ltr">
      <nav
        ref={railRef}
        className="message-nav-rail no-scrollbar pointer-events-auto relative overflow-y-auto overscroll-contain"
        onPointerMove={event => {
          pointerY.current = event.clientY
          followPointer(event.currentTarget)
        }}
        onPointerLeave={() => {
          pointerY.current = null
          setPreview(null)
        }}
        onScroll={event => followPointer(event.currentTarget)}
        onBlur={() => setPreview(null)}
      >
        {targets.map((row, index) => (
          <button
            key={row.id || row.dataset.messageId}
            type="button"
            className="message-nav-mark"
            data-distance={preview ? Math.abs(index - preview.index) : undefined}
            aria-label={[row.dataset.navAuthor, row.dataset.navPreview].filter(Boolean).join(' · ') || `#${index + 1}`}
            aria-current={index === active ? 'location' : undefined}
            onFocus={() => showPreview(index)}
            onClick={() => jump(row, index)}
          />
        ))}
      </nav>
      {preview && row && (
        <div className="message-nav-preview" aria-hidden="true" style={{ top: preview.center }}>
          {(author || answer) && (
            <div dir="auto" className="truncate font-medium">{answer ? [author, prompt].filter(Boolean).join(' · ') : author}</div>
          )}
          <div dir="auto" className="line-clamp-3 [overflow-wrap:anywhere]">{answer || prompt}</div>
        </div>
      )}
    </div>
  )

  return (
    <>
      {rail}
      {!atBottom && (
        <button
          type="button"
          aria-label={t('chat.backToBottom')}
          title={t('chat.backToBottom')}
          className="absolute bottom-3 left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--ink-secondary)] shadow-sm transition-colors hover:border-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          onClick={() => {
            const stream = streamRef.current!
            stream.scrollTop = stream.scrollHeight
          }}
        >
          <ArrowDown className="size-4" aria-hidden="true" />
        </button>
      )}
    </>
  )
}
