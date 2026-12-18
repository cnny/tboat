import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'

interface ConfirmOptions {
  title: string
  details: string
  description?: string
  confirmLabel: string
  danger?: boolean
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>
type Request = ConfirmOptions & { resolve: (accepted: boolean) => void }
const ConfirmContext = createContext<Confirm | null>(null)

export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext)
  if (!confirm) throw new Error('useConfirm requires ConfirmProvider')
  return confirm
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [request, setRequest] = useState<Request | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const confirm = useCallback<Confirm>(options => new Promise(resolve => {
    setRequest({ ...options, resolve })
  }), [])

  useLayoutEffect(() => {
    if (!request) return
    dialog.current?.showModal()
    // A scrollable file list can otherwise take the initial focus.
    cancelButton.current?.focus()
  }, [request])

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {request && (
        <dialog
          ref={dialog}
          role="alertdialog"
          aria-labelledby="confirm-title"
          aria-describedby="confirm-body"
          closedby="any"
          onClose={event => {
            request.resolve(event.currentTarget.returnValue === 'confirm')
            setRequest(null)
          }}
          onKeyDown={event => event.stopPropagation()}
          onMouseDown={event => event.stopPropagation()}
          data-state="open"
          className="tboat-dialog-panel studio-popover animate-card-in desktop-no-drag m-auto w-[400px] max-w-[calc(100vw-2rem)] rounded-2xl p-5 text-start text-[var(--ink-primary)] backdrop:bg-[rgba(42,36,26,0.22)] dark:backdrop:bg-black/50"
        >
          <h2 id="confirm-title" className="text-title-sm font-semibold">{request.title}</h2>
          <div id="confirm-body" className="mt-2 select-text">
            <p dir="auto" className="max-h-[40vh] overflow-y-auto whitespace-pre-wrap text-body [overflow-wrap:anywhere]">{request.details}</p>
            {request.description && (
              <p className="mt-1 text-body-sm leading-relaxed text-[var(--ink-secondary)]">{request.description}</p>
            )}
          </div>
          <form method="dialog" className="mt-5 flex flex-wrap justify-end gap-2 text-body-sm font-medium">
            <button ref={cancelButton} type="submit" value="cancel"
              className="studio-press min-h-8 min-w-16 rounded-lg bg-[var(--bg-subtle)] px-4 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]">
              {t('common.cancel')}
            </button>
            <button type="submit" value="confirm"
              className={`studio-press min-h-8 min-w-16 rounded-lg px-4 ${request.danger
                ? 'bg-rose-700 text-white hover:bg-rose-800'
                : 'studio-primary'}`}>
              {request.confirmLabel}
            </button>
          </form>
        </dialog>
      )}
    </ConfirmContext.Provider>
  )
}
