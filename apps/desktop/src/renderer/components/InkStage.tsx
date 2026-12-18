import React, { useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import { useI18n } from '../i18n'
import { InkPainting } from './InkPainting'

interface InkStageProps {
  children: React.ReactNode
  shortcuts?: React.ReactNode
  onScrollProgress?: (progress: number) => void
}

// Native scrolling keeps the shortcuts reachable by keyboard.
export function InkStage({ children, shortcuts, onScrollProgress }: InkStageProps) {
  const { t } = useI18n()
  const deck = useRef<HTMLElement>(null)
  return (
    <div
      className="ink-stage no-scrollbar"
      onScroll={({ currentTarget }) => {
        onScrollProgress?.(Math.min(1, currentTarget.scrollTop / currentTarget.clientHeight))
      }}
    >
      <section className={shortcuts ? 'ink-welcome' : 'ink-access'}>
        <InkPainting layout={shortcuts ? 'landscape' : 'side'} />
        {children}
        {shortcuts && (
          <button
            type="button"
            className="ink-deck-link"
            aria-label={t('chat.launchpad.deckTitle')}
            title={t('chat.launchpad.deckTitle')}
            onClick={() => deck.current?.scrollIntoView({ block: 'start' })}
          >
            <ChevronDown size={18} strokeWidth={1.5} />
          </button>
        )}
      </section>
      {shortcuts && (
        <section className="ink-deck" ref={deck}>
          <InkPainting layout="side" />
          {shortcuts}
        </section>
      )}
    </div>
  )
}
