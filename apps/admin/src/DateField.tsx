import { useId, useLayoutEffect, useRef, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { date, intl, number, tr } from './i18n'
import { positionMenu } from './positionMenu'
import './date-field.css'

type DateProps = {
  label: string
  name?: string
  min?: string
  max?: string
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  withTime?: boolean
}

// Calendar dates are day strings. Keep the local clock part of a memory expiry separate.
const iso = (day: Date) => day.toISOString().slice(0, 10)
function offset(day: string, days: number, months = 0) {
  const d = new Date(day)
  d.setUTCMonth(d.getUTCMonth() + months, d.getUTCDate() + days)
  return iso(d)
}

export function DateField({
  label,
  name,
  min,
  max,
  value,
  defaultValue = '',
  onChange,
  withTime,
}: DateProps) {
  const id = useId()
  const field = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [local, setLocal] = useState(defaultValue)
  const [cursor, setCursor] = useState('')
  const current = value ?? local
  const day = current.slice(0, 10)
  const now = new Date()
  const today = iso(new Date(now.getTime() - now.getTimezoneOffset() * 60000))
  const clamp = (d: string) => (min && d < min ? min : max && d > max ? max : d)
  const open = !!cursor
  const month = (cursor || today).slice(0, 7) + '-01'
  const previous = offset(month, 0, -1)
  const next = offset(month, 0, 1)
  const monthName = (d: string) => date(d, { year: 'numeric', month: 'long' })
  const region: Intl.Locale & { getWeekInfo?: () => { firstDay: number } } = new Intl.Locale(intl)
  const firstDay = region.getWeekInfo?.().firstDay ?? 1
  const start = offset(month, -((new Date(month).getUTCDay() - firstDay + 7) % 7))
  const change = (text: string) => {
    if (value === undefined) setLocal(text)
    onChange?.(text)
  }
  const pick = (d: string) => {
    const time = current.slice(11) || now.toTimeString().slice(0, 5)
    change(withTime && d ? d + 'T' + time : d)
    panel.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (open) return positionMenu(field.current!, panel.current!, false)
  }, [open])
  useLayoutEffect(() => {
    if (cursor)
      panel.current?.querySelector<HTMLButtonElement>('[data-current="true"]')?.focus({ preventScroll: true })
  }, [cursor])

  return (
    <div className="date-field" ref={field}>
      <input
        type={withTime ? 'datetime-local' : 'date'}
        name={name}
        aria-label={label}
        value={current}
        min={min}
        max={max}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'F4' || (e.altKey && e.key === 'ArrowDown')) {
            e.preventDefault()
            panel.current?.showPopover()
          }
        }}
      />
      <button
        type="button"
        ref={trigger}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        popoverTarget={id}
      >
        <CalendarDays size={16} />
      </button>
      <div
        id={id}
        ref={panel}
        className="pick-panel studio-popover date-panel"
        popover="auto"
        role="dialog"
        aria-label={label}
        onToggle={(e) => setCursor(e.newState === 'open' ? clamp(day || today) : '')}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.stopPropagation()
        }}
      >
        {open && (
          <>
            <div className="date-header">
              <button
                type="button"
                disabled={!!min && offset(month, -1) < min}
                aria-label={monthName(previous)}
                onClick={() => setCursor(clamp(previous))}
              >
                <ChevronLeft size={16} />
              </button>
              <strong aria-live="polite">{monthName(month)}</strong>
              <button
                type="button"
                disabled={!!max && next > max}
                aria-label={monthName(next)}
                onClick={() => setCursor(clamp(next))}
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <div
              className="date-grid"
              onKeyDown={(e) => {
                const right = document.documentElement.dir === 'rtl' ? -1 : 1
                const steps: Record<string, number> = {
                  ArrowUp: -7,
                  ArrowDown: 7,
                  ArrowLeft: -right,
                  ArrowRight: right,
                }
                if (steps[e.key]) {
                  e.preventDefault()
                  setCursor(clamp(offset(cursor, steps[e.key])))
                }
              }}
            >
              {Array.from({ length: 7 }, (_, i) => (
                <small key={i}>{date(offset(start, i), { weekday: 'narrow' })}</small>
              ))}
              {Array.from({ length: 42 }, (_, i) => {
                const d = offset(start, i)
                return (
                  <button
                    type="button"
                    key={d}
                    data-current={d === cursor}
                    tabIndex={d === cursor ? 0 : -1}
                    disabled={d !== clamp(d)}
                    data-muted={d < month || d >= next}
                    aria-current={d === today ? 'date' : undefined}
                    aria-pressed={d === day}
                    aria-label={date(d)}
                    onClick={() => pick(d)}
                  >
                    {number(Number(d.slice(-2)))}
                  </button>
                )
              })}
            </div>
            <div className="date-footer">
              <button type="button" disabled={!current} onClick={() => pick('')}>
                {tr('clearDate')}
              </button>
              <button type="button" disabled={clamp(today) !== today} onClick={() => pick(today)}>
                {tr('today')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
