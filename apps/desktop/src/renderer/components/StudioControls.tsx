import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Search, X } from 'lucide-react'
import { useI18n } from '../i18n'
import { PortalPopover } from './Motion'

export interface StudioSelectOption<T extends string = string> {
  value: T
  label: string
  description?: string
  disabled?: boolean
  dividerBefore?: boolean
  tone?: 'default' | 'accent'
  dotClassName?: string
  icon?: React.ReactNode
}

interface SelectProps<T extends string> {
  value: T
  options: Array<StudioSelectOption<T>>
  onChange: (value: T) => void
  leadingIcon?: React.ReactNode
  placeholder?: string
  disabled?: boolean
  className?: string
  align?: 'left' | 'right'
  ariaLabel?: string
  size?: 'sm' | 'md'
}

interface PillProps<T extends string> extends SelectProps<T> {
  prefixLabel?: string
  menuMinWidth?: number
  title?: string
  iconOnly?: boolean
}

interface SelectActions {
  required?: boolean
  onClear?: () => void
}

export function StudioSelect<T extends string = string>(props: SelectProps<T> & SelectActions) {
  return <SelectControl size="sm" align="right" {...props} />
}

export function PropertyPillSelect<T extends string = string>(props: PillProps<T>) {
  return <SelectControl {...props} inline />
}

interface EditableOptions {
  type?: 'text' | 'search'
  maxLength?: number
}

export function StudioCombobox({ suggestions, type, maxLength, ...props }:
  Omit<SelectProps<string>, 'options'> & EditableOptions & { suggestions: string[] }) {
  const options = [...new Set(suggestions)].map(name => ({ value: name, label: name }))
  return <SelectControl {...props} options={options} editable={{ type, maxLength }} />
}

function SelectControl<T extends string>({
  value, options, onChange, leadingIcon, placeholder, ariaLabel, title, prefixLabel,
  inline, iconOnly, size = 'md', disabled = false, required, onClear, className = '', align = 'left', menuMinWidth, editable
}: PillProps<T> & SelectActions & { inline?: boolean; editable?: EditableOptions }): React.JSX.Element {
  const { t } = useI18n()
  const listId = React.useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState<T | null>(null)
  const selected = options.find(o => o.value === value)
  const label = selected?.label || placeholder || t('common.selectPlaceholder')
  const clearLabel = onClear && selected ? `${t('common.remove')} ${label}` : null
  const searchable = !editable && options.length >= 10
  const filter = (editable ? value : searchable ? query : '').trim().toLocaleLowerCase()
  const visible = filter ? options.filter(o => o.label.toLocaleLowerCase().includes(filter)) : options
  const expanded = open && !disabled && (!editable || visible.length > 0)
  const enabled = visible.filter(o => !o.disabled)
  const active = enabled.find(o => o.value === cursor) ??
    (editable ? undefined : (!filter && selected && !selected.disabled ? selected : enabled[0]))
  const activeId = active ? listId + '-' + visible.indexOf(active) : undefined

  const show = () => {
    setCursor(null)
    setQuery('')
    setOpen(true)
  }
  const close = useCallback(() => {
    setOpen(false)
    setCursor(null)
    triggerRef.current?.focus({ preventScroll: true })
  }, [])
  const choose = (option: StudioSelectOption<T>) => {
    close()
    if (value !== option.value) onChange(option.value)
  }
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Tab') {
      close()
      return
    }
    if (e.key === 'Enter' || (!editable && !searchable && e.key === ' ')) {
      if (editable && !active) return
      e.preventDefault()
      e.stopPropagation()
      if (active && !e.repeat) choose(active)
      return
    }
    if (!enabled.length) return
    const index = active ? enabled.indexOf(active) : -1
    let next: number
    if (e.key === 'ArrowDown') next = (index + 1) % enabled.length
    else if (e.key === 'ArrowUp') next = index <= 0 ? enabled.length - 1 : index - 1
    else if (!editable && !searchable && e.key === 'Home') next = 0
    else if (!editable && !searchable && e.key === 'End') next = enabled.length - 1
    else return
    e.preventDefault()
    e.stopPropagation()
    setOpen(true)
    setCursor(enabled[next]!.value)
  }

  // The portal mounts after its anchor. Focus and reveal the current row on mount as well as on navigation.
  const focusMenu = useCallback((node: HTMLElement | null) => {
    if (open) node?.focus({ preventScroll: true })
  }, [open])
  const reveal = useCallback((node: HTMLElement | null) => {
    if (open) node?.scrollIntoView({ block: 'nearest' })
  }, [open])

  const triggerStyle = inline
    ? `studio-action ${iconOnly ? 'studio-action-icon' : 'max-w-full min-w-0 justify-start'} ${size === 'sm' ? 'studio-action-sm' : ''} ${className}`
    : `flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] text-body-sm text-[var(--ink-primary)] hover:border-[var(--border-strong)] aria-expanded:border-[var(--accent)] aria-expanded:ring-[3px] aria-expanded:ring-[var(--accent-ring)] ${size === 'md' ? 'h-9 px-3' : 'h-8 px-2.5'}`
  const trigger = editable ? (
    <input
      {...editable}
      ref={inputRef}
      role="combobox"
      aria-label={ariaLabel}
      aria-autocomplete="list"
      aria-controls={expanded ? listId : undefined}
      aria-expanded={expanded}
      aria-activedescendant={expanded ? activeId : undefined}
      autoComplete="off"
      disabled={disabled}
      placeholder={placeholder}
      value={value}
      onFocus={show}
      onClick={show}
      onBlur={close}
      onChange={e => {
        show()
        onChange(e.target.value as T)
      }}
      onKeyDown={handleKeyDown}
      className={`studio-control min-w-0 rounded-lg px-3 text-body-sm text-[var(--ink-primary)] ${size === 'md' ? 'h-9' : 'h-8'} ${className}`}
    />
  ) : (
    <button
      ref={triggerRef}
      type="button"
      aria-label={ariaLabel ?? (iconOnly ? label : undefined)}
      aria-haspopup="listbox"
      aria-expanded={expanded}
      aria-controls={expanded ? listId : undefined}
      title={title || label}
      disabled={disabled}
      onClick={() => open ? close() : show()}
      onKeyDown={e => {
        if (onClear && selected && (e.key === 'Backspace' || e.key === 'Delete')) {
          e.preventDefault()
          onClear()
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          show()
        }
      }}
      className={`${triggerStyle} text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45`}
    >
      {iconOnly ? leadingIcon : <span className={`flex min-w-0 items-center gap-1.5 ${clearLabel ? 'pe-6' : ''}`}>
        {selected?.dotClassName && <span className={`size-1.5 shrink-0 rounded-full ${selected.dotClassName}`} />}
        {(selected?.icon || leadingIcon) && <span className="shrink-0 text-[var(--ink-muted)]">{selected?.icon || leadingIcon}</span>}
        {prefixLabel && <span className="shrink-0 text-[var(--ink-muted)]">{prefixLabel}</span>}
        <span className={`truncate ${!selected || (!value && (inline || required)) ? 'text-[var(--ink-muted)]' : ''}`}>{label}</span>
      </span>}
      {!iconOnly && <ChevronDown strokeWidth={1.5} className={`${inline ? 'size-3' : 'size-3.5'} shrink-0 text-[var(--ink-muted)] transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />}
    </button>
  )

  return (
    <>
      {inline || editable ? trigger : (
        <div className={`relative inline-block min-w-0 ${className}`}>
          {trigger}
          {clearLabel && onClear && (
            <button
              type="button"
              disabled={disabled}
              title={clearLabel}
              aria-label={clearLabel}
              onClick={() => { close(); onClear() }}
              className="absolute end-8 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="size-3.5" strokeWidth={1.5} />
            </button>
          )}
          {required && (
            <input
              className="pointer-events-none absolute inset-0 h-full w-full opacity-0"
              aria-label={ariaLabel}
              required
              tabIndex={-1}
              disabled={disabled}
              value={selected?.value ?? ''}
              onChange={() => {}}
              onInvalid={e => {
                e.preventDefault()
                triggerRef.current?.focus()
                show()
              }}
            />
          )}
        </div>
      )}
      <PortalPopover
        open={expanded}
        onClose={close}
        anchorRef={editable ? inputRef : triggerRef}
        align={align}
        sideOffset={4}
        minWidth={menuMinWidth ?? (searchable ? 220 : 168)}
        matchAnchorWidth={!inline}
        className="flex max-h-[min(260px,45vh)] max-w-[min(92vw,32rem)] flex-col overflow-hidden rounded-lg p-1"
      >
        {searchable && (
          <div className="mb-1 flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-2 py-1.5 text-[var(--ink-muted)]">
            <Search className="size-3.5 shrink-0" strokeWidth={1.5} />
            <input
              ref={focusMenu}
              role="combobox"
              aria-label={t('common.search')}
              aria-controls={listId}
              aria-expanded={open}
              aria-activedescendant={activeId}
              autoComplete="off"
              placeholder={t('common.search')}
              value={query}
              onChange={e => { setQuery(e.target.value); setCursor(null) }}
              onKeyDown={handleKeyDown}
              className="min-w-0 flex-1 bg-transparent text-body-sm text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)]"
            />
          </div>
        )}
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel || label}
          aria-required={required}
          aria-activedescendant={searchable ? undefined : activeId}
          ref={searchable || editable ? undefined : focusMenu}
          tabIndex={-1}
          onKeyDown={handleKeyDown}
          className="min-h-0 overflow-y-auto overscroll-contain outline-none"
        >
          {visible.map((opt, i) => (
            <React.Fragment key={opt.value}>
              {opt.dividerBefore && i > 0 && <div className="my-1 h-px bg-[var(--border-hairline)]" />}
              <button
                id={listId + '-' + i}
                type="button"
                role="option"
                tabIndex={-1}
                title={opt.label}
                aria-selected={opt.value === value}
                disabled={opt.disabled}
                ref={opt === active ? reveal : undefined}
                onMouseDown={e => e.preventDefault()}
                onClick={() => choose(opt)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm transition-colors enabled:hover:bg-[var(--bg-hover)] disabled:opacity-40 ${opt === active ? 'bg-[var(--bg-active)]' : ''} ${opt.tone === 'accent' ? 'font-medium text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'}`}
              >
                {opt.dotClassName && <span className={`size-1.5 shrink-0 rounded-full ${opt.dotClassName}`} />}
                {opt.icon && <span className="shrink-0">{opt.icon}</span>}
                <span className="min-w-0 flex-1">
                  <span className={`block truncate ${opt.value === value ? 'font-medium' : ''}`}>{opt.label}</span>
                  {opt.description && <span className="mt-0.5 block truncate text-micro text-[var(--ink-muted)]">{opt.description}</span>}
                </span>
                {opt.value === value && <Check strokeWidth={1.75} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />}
              </button>
            </React.Fragment>
          ))}
          {!visible.length && <div role="status" className="px-2 py-3 text-center text-body-sm text-[var(--ink-muted)]">{t('common.noMatches')}</div>}
        </div>
      </PortalPopover>
    </>
  )
}

export function StudioCheckbox({
  checked,
  onChange,
  label,
  disabled = false,
  ariaLabel,
  className = ''
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label?: React.ReactNode
  disabled?: boolean
  ariaLabel?: string
  className?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`group inline-flex cursor-pointer items-center gap-2 text-left text-caption text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-45 select-none ${className}`}
    >
      <span
        aria-hidden="true"
        className={`flex size-[14px] shrink-0 items-center justify-center rounded-[3.5px] border transition-colors duration-100 ${
          checked
            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
            : 'border-[var(--border-strong)] bg-transparent group-hover:border-[var(--ink-secondary)]'
        }`}
      >
        {checked && <Check strokeWidth={2.5} className="size-2.5" />}
      </span>
      {label !== undefined && <span className="leading-snug">{label}</span>}
    </button>
  )
}

export function StudioSwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  ariaLabel?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`studio-switch-track relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full disabled:cursor-not-allowed disabled:opacity-40 ${
        checked
          ? 'bg-[var(--switch-on)]'
          : 'bg-[var(--switch-off)]'
      }`}
    >
      <span
        className={`studio-switch-thumb inline-block size-4 rounded-full shadow-xs ${
          checked
            ? 'translate-x-[18px] bg-[var(--switch-thumb)]'
            : 'translate-x-[2px] bg-[var(--switch-thumb-off)]'
        }`}
      />
    </button>
  )
}

export interface StudioSegmentedOption<T extends string = string> {
  value: T
  label: string
  icon?: React.ComponentType<{ className?: string; strokeWidth?: number }>
  title?: string
}

export function StudioSegmented<T extends string = string>({
  value,
  options,
  onChange,
  disabled = false,
  className = ''
}: {
  value: T | null
  options: Array<StudioSegmentedOption<T>>
  onChange: (value: T) => void
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null)
  const [animateThumb, setAnimateThumb] = useState(false)

  const activeIndex = options.findIndex((o) => o.value === value)
  const labelsKey = options.map((o) => `${o.value}:${o.label}`).join('|')

  const measure = useCallback(() => {
    const btn = activeIndex >= 0 ? itemRefs.current[activeIndex] : null
    if (!btn) {
      setThumb(null)
      return
    }
    const left = btn.offsetLeft
    const width = btn.offsetWidth
    if (width <= 0) return
    setThumb((prev) =>
      prev && prev.left === left && prev.width === width ? prev : { left, width }
    )
  }, [activeIndex])

  useLayoutEffect(() => {
    measure()
    const raf = window.requestAnimationFrame(() => setAnimateThumb(true))
    return () => window.cancelAnimationFrame(raf)
  }, [measure, labelsKey])

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measure())
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure])

  return (
    <div
      ref={containerRef}
      className={`relative inline-flex items-center gap-0.5 py-0.5 ${
        disabled ? 'opacity-45' : ''
      } ${className}`}
    >
      {activeIndex >= 0 && thumb && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0.5 left-0 rounded-md bg-[var(--bg-active)] ${
            animateThumb ? 'studio-segmented-thumb' : ''
          }`}
          style={{
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left}px, 0, 0)`
          }}
        />
      )}
      {options.map((opt, idx) => {
        const Icon = opt.icon
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            ref={(el) => {
              itemRefs.current[idx] = el
            }}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-caption whitespace-nowrap transition-colors ${
              active
                ? `${thumb ? '' : 'bg-[var(--bg-active)]'} font-medium text-[var(--ink-primary)]`
                : 'text-[var(--ink-secondary)] enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--ink-primary)]'
            } disabled:cursor-not-allowed`}
          >
            {Icon && <Icon className="size-3 shrink-0" strokeWidth={1.5} />}
            <span>{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function StudioGroupCard({
  children,
  className = ''
}: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <div
      className={`studio-group divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-xs ${className}`}
    >
      {children}
    </div>
  )
}

export function StudioSettingRow({
  title,
  description,
  control,
  align = 'center',
  className = ''
}: {
  title: React.ReactNode
  description?: React.ReactNode
  control: React.ReactNode
  align?: 'center' | 'start'
  className?: string
}): React.JSX.Element {
  return (
    <div
      className={`setting-row flex min-h-[44px] justify-between gap-4 px-4 py-2.5 ${
        align === 'start' ? 'items-start' : 'items-center'
      } ${className}`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-body-sm font-normal text-[var(--ink-primary)]">{title}</div>
        {description && (
          <div className="mt-0.5 text-caption text-[var(--ink-muted)]">
            {description}
          </div>
        )}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  )
}

export function StudioValueButton({
  children,
  onClick
}: {
  children: React.ReactNode
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-7 items-center gap-1.5 rounded-md px-1 text-right text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
    >
      {children}
      <ChevronRight className="size-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.5} />
    </button>
  )
}

export function StudioSectionHeader({
  title,
  subtitle
}: {
  title: string
  subtitle?: string
}): React.JSX.Element {
  return (
    <div className="studio-section-heading px-0.5 pt-5 pb-2 first:pt-0">
      <div className="text-caption font-medium text-[var(--ink-muted)]">{title}</div>
      {subtitle && (
        <div className="mt-0.5 text-micro text-[var(--ink-muted)]/85">{subtitle}</div>
      )}
    </div>
  )
}
