import { tr, intl } from './i18n'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { Inbox, X } from 'lucide-react'

export function Modal({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const label = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={label}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom)
          onClose()
      }}
    >
      <div className="toolbar">
        <h2 id={label}>{title}</h2>
        <button className="quiet" onClick={onClose} aria-label={tr('close')} type="button">
          <X size={18} />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function Loading() {
  return (
    <div role="status" className="loading">
      <span />
      {tr('loading')}
    </div>
  )
}

export function Empty({ text }: { text: string }) {
  return (
    <div className="empty">
      <Inbox size={22} />
      {text}
    </div>
  )
}

export function ErrorMessage({ error }: { error: string }) {
  return error ? (
    <p className="error-message" role="alert">
      {error}
    </p>
  ) : null
}

export function formatTime(iso?: string | null) {
  return iso
    ? new Date(iso).toLocaleString(intl, { hour12: false, dateStyle: 'medium', timeStyle: 'short' })
    : '—'
}
