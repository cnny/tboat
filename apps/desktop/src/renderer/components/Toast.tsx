import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, AlertTriangle, ArrowRight, CheckCircle2, Info, Sparkles, X } from 'lucide-react'
import { useI18n } from '../i18n'

export type ToastTone = 'success' | 'error' | 'warning' | 'info' | 'skill'

export interface ToastInput {
  tone?: ToastTone
  kind?: ToastTone
  title: string
  description?: string
  action?: {
    label: string
    onClick: () => void
  }
}

interface ToastItem extends ToastInput {
  id: string
  tone: ToastTone
  leaving?: boolean
}

interface ToastTimerEntry {
  timerId: number
  startedAt: number
  remainingMs: number
}

interface ToastCtx {
  notify: (input: ToastInput) => void
  push: (input: ToastInput) => void
}

const TOAST_DURATION_MS = 4000
const TOAST_EXIT_MS = 190

const Context = createContext<ToastCtx>({ notify: () => {}, push: () => {} })

export function ToastProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { t } = useI18n()
  const [items, setItems] = useState<ToastItem[]>([])
  const timersRef = useRef<Map<string, ToastTimerEntry>>(new Map())

  const clearToastTimer = useCallback((id: string) => {
    const entry = timersRef.current.get(id)
    if (entry) {
      window.clearTimeout(entry.timerId)
      timersRef.current.delete(id)
    }
  }, [])

  const dismiss = useCallback(
    (id: string) => {
      clearToastTimer(id)
      setItems((prev) => prev.map((item) => (item.id === id ? { ...item, leaving: true } : item)))
      window.setTimeout(() => {
        setItems((prev) => prev.filter((item) => item.id !== id))
      }, TOAST_EXIT_MS)
    },
    [clearToastTimer]
  )

  const scheduleDismiss = useCallback(
    (id: string, durationMs: number) => {
      clearToastTimer(id)
      const startedAt = Date.now()
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(id)
        dismiss(id)
      }, Math.max(120, durationMs))
      timersRef.current.set(id, { timerId, startedAt, remainingMs: durationMs })
    },
    [clearToastTimer, dismiss]
  )

  const pauseToast = useCallback((id: string) => {
    const entry = timersRef.current.get(id)
    if (!entry) return
    window.clearTimeout(entry.timerId)
    const elapsed = Date.now() - entry.startedAt
    timersRef.current.set(id, {
      timerId: 0,
      startedAt: entry.startedAt,
      remainingMs: Math.max(300, entry.remainingMs - elapsed)
    })
  }, [])

  const resumeToast = useCallback(
    (id: string) => {
      const entry = timersRef.current.get(id)
      if (!entry || entry.timerId !== 0) return
      scheduleDismiss(id, entry.remainingMs)
    },
    [scheduleDismiss]
  )

  useEffect(() => {
    const map = timersRef.current
    return () => {
      for (const entry of map.values()) {
        if (entry.timerId) window.clearTimeout(entry.timerId)
      }
      map.clear()
    }
  }, [])

  const notify = useCallback(
    (input: ToastInput) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const item: ToastItem = { ...input, id, tone: input.tone ?? input.kind ?? 'info' }
      setItems((prev) => {
        // Deduplicate rapid identical titles and cap at max 2 visible
        const active = prev.filter((x) => !x.leaving && x.title !== item.title)
        const leaving = prev.filter((x) => x.leaving)
        return [...leaving, ...active.slice(-1), item]
      })
      scheduleDismiss(id, TOAST_DURATION_MS)
    },
    [scheduleDismiss]
  )

  const ctxValue = useMemo<ToastCtx>(() => ({ notify, push: notify }), [notify])

  return (
    <Context.Provider value={ctxValue}>
      {children}
      {/* Crisp Bottom-Right Frosted Cards — shifts left & above composer when Inspector/Terminal drawer is open */}
      <div
        className="chat-notice toast-stack pointer-events-none fixed bottom-[20px] z-50 flex flex-col items-end gap-2 transition-[right,bottom] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] empty:hidden"
      >
        {items.map((item) => (
          <div
            key={item.id}
            onMouseEnter={() => pauseToast(item.id)}
            onMouseLeave={() => resumeToast(item.id)}
            className={`group/toast studio-popover pointer-events-auto relative flex max-w-[352px] items-start gap-2.5 overflow-hidden rounded-lg px-3.5 py-3 text-[var(--ink-primary)] ${
              item.leaving ? 'animate-toast-out pointer-events-none' : 'animate-toast-in'
            }`}
          >
            {item.tone === 'success' ? (
              <CheckCircle2 className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-emerald-500" />
            ) : item.tone === 'error' ? (
              <AlertCircle className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-rose-500" />
            ) : item.tone === 'warning' ? (
              <AlertTriangle className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-amber-500" />
            ) : item.tone === 'skill' ? (
              <Sparkles className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-[var(--accent-ink)]" />
            ) : (
              <Info className="animate-pop-in mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]" />
            )}

            <div className="min-w-0 flex-1 text-body-sm [overflow-wrap:anywhere]">
              <div className="font-medium text-[var(--ink-primary)]">{item.title}</div>
              {item.description ? (
                <div className={`mt-1 leading-relaxed text-[var(--ink-secondary)] ${item.action ? 'line-clamp-3' : ''}`}>
                  {item.description}
                </div>
              ) : null}
              {item.action ? (
                <button
                  type="button"
                  onClick={() => {
                    item.action?.onClick()
                    dismiss(item.id)
                  }}
                  className="studio-action studio-action-accent mt-1.5 -mb-1 -ml-2"
                >
                  {item.action.label}
                  <ArrowRight strokeWidth={1.6} className="size-3.5" />
                </button>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => dismiss(item.id)}
              className="studio-action studio-action-icon -mt-1 -mr-1.5"
              aria-label={t('common.close')}
            >
              <X strokeWidth={1.5} className="size-3.5" />
            </button>

            {!item.leaving && (
              <span
                aria-hidden="true"
                className={`tboat-toast-progress pointer-events-none absolute right-0 bottom-0 left-0 h-0.5 opacity-40 ${
                  item.tone === 'success'
                    ? 'bg-emerald-500'
                    : item.tone === 'error'
                      ? 'bg-rose-500'
                      : item.tone === 'warning'
                        ? 'bg-amber-500'
                        : item.tone === 'skill'
                          ? 'bg-[var(--accent)]'
                          : 'bg-[var(--ink-muted)]'
                }`}
              />
            )}
          </div>
        ))}
      </div>
    </Context.Provider>
  )
}

export function useToast(): ToastCtx {
  return useContext(Context)
}
