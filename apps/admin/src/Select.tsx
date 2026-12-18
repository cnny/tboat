import { Fragment, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown, Search } from 'lucide-react'
import { intl, tr } from './i18n'
import { positionMenu } from './positionMenu'
import './select.css'

type Option = {
  value: string
  label: string
  description?: string
  group?: string
  lang?: string
  dir?: string
}

export function options(labels: Record<string, string>, group?: string): Option[] {
  return Object.entries(labels).map(([value, label]) => ({ value, label, group }))
}

export function namedOptions(items: { id: string; name: string }[]): Option[] {
  return items.map(({ id, name }) => ({ value: id, label: name }))
}

type SelectProps = {
  options: Option[]
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  name?: string
  required?: boolean
  disabled?: boolean
  'aria-label'?: string
  className?: string
  icon?: ReactNode
  editable?: { id: string; placeholder: string; commit: (text: string) => void }
}

export function Select({
  options,
  value,
  defaultValue,
  onChange,
  name,
  disabled,
  required,
  icon,
  'aria-label': label,
  className = '',
  editable,
}: SelectProps) {
  const id = useId()
  const listId = id + '-list'
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [local, setLocal] = useState(defaultValue)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState<string | null>(null)
  const selected = options.find((o) => o.value === (value ?? local)) ?? options[0]
  const searchable = !editable && options.length >= 10
  const filter = (editable ? (value ?? '') : query).trim().toLocaleLowerCase(intl)
  const visible = filter
    ? options.filter(
        (o) =>
          o.label.toLocaleLowerCase(intl).includes(filter) ||
          o.description?.toLocaleLowerCase(intl).includes(filter),
      )
    : options
  const active =
    visible.find((o) => o.value === cursor) ?? (editable ? undefined : filter ? visible[0] : selected)
  const activeId = active ? listId + '-' + visible.indexOf(active) : undefined

  function show() {
    if (!panel.current?.matches(':popover-open')) panel.current?.showPopover()
  }
  function close() {
    panel.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }
  function choose(option: Option) {
    close()
    if (editable) editable.commit(option.value)
    else if (selected?.value !== option.value) {
      if (value === undefined) setLocal(option.value)
      onChange?.(option.value)
    }
  }

  useLayoutEffect(() => {
    if (!open) return
    const anchor = (input.current ?? trigger.current)!
    const cleanup = positionMenu(anchor, panel.current!)
    search.current?.focus({ preventScroll: true })
    return cleanup
  }, [open])

  useLayoutEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeId])

  function keyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    const key = e.key
    if (open && key === 'Tab') {
      close()
      return
    }
    if (open && key === 'Escape') close()
    else if (open && (key === 'Enter' || (!editable && !searchable && key === ' '))) {
      if (active) choose(active)
      else if (editable) {
        close()
        editable.commit(value ?? '')
      }
    } else if (editable && ['Enter', ',', '，', '、'].includes(key)) {
      close()
      editable.commit(value ?? '')
    } else if (visible.length && (key === 'ArrowDown' || key === 'ArrowUp')) {
      if (!open) show()
      if (open || editable) {
        const index = active ? visible.indexOf(active) : -1
        const next =
          key === 'ArrowDown' ? (index + 1) % visible.length : index <= 0 ? visible.length - 1 : index - 1
        setCursor(visible[next].value)
      }
    } else if (open && !editable && !searchable && (key === 'Home' || key === 'End')) {
      setCursor(visible[key === 'Home' ? 0 : visible.length - 1].value)
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  return (
    <>
      {editable ? (
        <input
          ref={input}
          id={editable.id}
          name={name}
          value={value}
          autoComplete="off"
          placeholder={editable.placeholder}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? activeId : undefined}
          onFocus={() => {
            if (visible.length) show()
          }}
          onClick={() => {
            if (visible.length) show()
          }}
          onChange={(e) => {
            setCursor(null)
            onChange?.(e.target.value)
            if (options.length) show()
          }}
          onKeyDown={keyDown}
          onBlur={(e) => {
            close()
            editable.commit(e.currentTarget.value)
          }}
        />
      ) : (
        <button
          ref={trigger}
          type="button"
          className={'pick studio-control ' + className}
          disabled={disabled || !options.length}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && !searchable ? activeId : undefined}
          title={selected?.label}
          popoverTarget={id}
          onKeyDown={keyDown}
        >
          {icon}
          <span>
            <bdi dir={selected?.dir} lang={selected?.lang}>
              {selected?.label ?? tr('choose')}
            </bdi>
          </span>
          <ChevronDown size={14} />
        </button>
      )}
      {!editable && name && (
        <input
          className="pick-field"
          type={required ? 'text' : 'hidden'}
          tabIndex={-1}
          name={name}
          required={required}
          disabled={disabled}
          value={selected?.value ?? ''}
          onChange={() => {}}
          onInvalid={(e) => {
            e.preventDefault()
            trigger.current?.focus()
            show()
          }}
        />
      )}
      <div
        id={id}
        ref={panel}
        popover="auto"
        className="pick-panel studio-popover"
        onToggle={(e) => {
          setOpen(e.newState === 'open')
          if (e.newState === 'closed') {
            setQuery('')
            setCursor(null)
          }
        }}
      >
        {open && (
          <>
            {searchable && (
              <div className="pick-search">
                <Search size={15} />
                <input
                  ref={search}
                  role="combobox"
                  autoComplete="off"
                  aria-label={tr('search')}
                  aria-controls={listId}
                  aria-expanded="true"
                  aria-activedescendant={activeId}
                  placeholder={tr('search')}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setCursor(null)
                  }}
                  onKeyDown={keyDown}
                />
              </div>
            )}
            <div
              id={listId}
              className="pick-options"
              role="listbox"
              aria-label={label ?? selected?.label}
              aria-required={required}
            >
              {visible.map((opt, i) => {
                const checked = !editable && opt === selected
                return (
                  <Fragment key={opt.value}>
                    {opt.group && visible[i - 1]?.group !== opt.group && (
                      <div className="pick-group">{opt.group}</div>
                    )}
                    <button
                      id={listId + '-' + i}
                      role="option"
                      type="button"
                      tabIndex={-1}
                      aria-selected={checked}
                      data-active={(cursor !== null || !!filter) && active === opt}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(opt)}
                    >
                      <span dir={opt.dir ?? 'auto'} lang={opt.lang}>
                        {opt.label}
                        {opt.description && <small>{opt.description}</small>}
                      </span>
                      {checked && <Check size={15} />}
                    </button>
                  </Fragment>
                )
              })}
              {!visible.length && <div role="status">{tr('noMatches')}</div>}
            </div>
          </>
        )}
      </div>
    </>
  )
}
