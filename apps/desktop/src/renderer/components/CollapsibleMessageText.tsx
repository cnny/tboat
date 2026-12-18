import React, { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useI18n } from '../i18n'

const previewStyle = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 6,
  overflow: 'hidden'
} as const

// Recheck the reader's position before the timeline follows a change in height.
export const MessageToggleContext = React.createContext<(() => void) | null>(null)

export function CollapsibleMessageText({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  const onToggle = React.useContext(MessageToggleContext)
  const textRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState<boolean | null>(null)

  useLayoutEffect(() => {
    const text = textRef.current!
    const toggle = toggleRef.current!
    const measure = () => {
      const lineHeight = parseFloat(getComputedStyle(text).lineHeight)
      toggle.hidden = Math.round(text.scrollHeight / lineHeight) <= previewStyle.WebkitLineClamp
    }
    // Include the toggle in the timeline's initial scroll measurement.
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(text)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (expanded === null) return
    if (!expanded) textRef.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    onToggle?.()
  }, [expanded, onToggle])

  return (
    <>
      <div ref={textRef} style={expanded ? undefined : previewStyle}>{children}</div>
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={!!expanded}
        onClick={() => setExpanded(!expanded)}
        className="mt-1 flex items-center gap-0.5 text-caption font-medium text-[var(--accent-ink)] hover:underline"
      >
        {t(expanded ? 'chat.message.collapse' : 'chat.message.expand')}
        <ChevronDown aria-hidden className={`size-3.5 ${expanded ? 'rotate-180' : ''}`} />
      </button>
    </>
  )
}
