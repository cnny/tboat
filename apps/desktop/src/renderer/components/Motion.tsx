import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/**
 * Tracks nested portal elements so clicking inside a child PortalPopover
 * (e.g. a StudioSelect dropdown opened inside another popover) never triggers
 * outside-click dismissal of its parent popover.
 */
interface PortalScopeContextValue {
  depth: number
  registerElement: (el: HTMLElement) => () => void
}

const PortalScopeContext = createContext<PortalScopeContextValue | null>(null)

/**
 * Module-level Escape stack so pressing Escape only closes the topmost open
 * PortalPopover rather than closing parent popovers/modals simultaneously.
 */
const escapeCloseStack: Array<() => void> = []

function pushEscapeHandler(fn: () => void): () => void {
  escapeCloseStack.push(fn)
  return () => {
    const idx = escapeCloseStack.lastIndexOf(fn)
    if (idx !== -1) escapeCloseStack.splice(idx, 1)
  }
}

let globalEscapeListenerBound = false
function ensureGlobalEscapeListener(): void {
  if (globalEscapeListenerBound || typeof window === 'undefined') return
  globalEscapeListenerBound = true
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target instanceof Element && e.target.closest('dialog:modal'))) return
      const top = escapeCloseStack[escapeCloseStack.length - 1]
      if (top) {
        e.preventDefault()
        e.stopImmediatePropagation()
        top()
      }
    },
    true
  )
}

/**
 * Keeps an element mounted across its CSS enter/exit transition so React
 * conditional overlays, drawers, popovers and accordions animate cleanly
 * in BOTH directions without external animation libraries.
 */
export function usePresence(
  open: boolean,
  exitDurationMs = 180
): {
  mounted: boolean
  dataState: 'open' | 'closed'
} {
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(false)
  const mountedRef = useRef(mounted)
  mountedRef.current = mounted

  useEffect(() => {
    if (open) {
      setMounted(true)
      let raf1 = 0
      let raf2 = 0
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setShown(true)
        })
      })
      return () => {
        window.cancelAnimationFrame(raf1)
        window.cancelAnimationFrame(raf2)
      }
    }

    setShown(false)
    if (!mountedRef.current) return
    const timer = window.setTimeout(() => {
      setMounted(false)
    }, exitDurationMs)
    return () => window.clearTimeout(timer)
  }, [open, exitDurationMs])

  return {
    mounted: open || mounted,
    dataState: open && shown ? 'open' : 'closed'
  }
}

/**
 * Retains the last non-nullish value while an overlay is playing its exit animation,
 * preventing content from flashing blank during fade/slide-out.
 */
export function useRetainedValue<T>(
  value: T | null | undefined,
  retain: boolean
): T | null | undefined {
  const lastRef = useRef<T | null | undefined>(value)
  if (value !== null && value !== undefined) {
    lastRef.current = value
  }
  return value ?? (retain ? lastRef.current : value)
}

export function MotionModal({
  open,
  onClose,
  variant = 'dialog',
  backdropClassName = '',
  panelClassName = '',
  exitDurationMs = 180,
  children
}: {
  open: boolean
  onClose?: () => void
  variant?: 'dialog' | 'palette' | 'lightbox'
  backdropClassName?: string
  panelClassName?: string
  exitDurationMs?: number
  children: React.ReactNode
}): React.JSX.Element | null {
  const { mounted, dataState } = usePresence(open, exitDurationMs)

  useEffect(() => {
    if (!open || !onClose) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (escapeCloseStack.length > 0) return
      e.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!mounted) return null

  const defaultBackdrop =
    variant === 'palette'
      ? 'fixed inset-0 z-[200] flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-[2px]'
      : variant === 'lightbox'
        ? 'fixed inset-0 z-[200] flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs'
        : 'fixed inset-0 z-[200] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]'

  const panelMotionClass =
    variant === 'palette'
      ? 'tboat-palette-panel'
      : variant === 'lightbox'
        ? 'tboat-lightbox-panel'
        : 'tboat-dialog-panel'

  const resolvedBackdrop = !backdropClassName
    ? defaultBackdrop
    : /\b(?:fixed|absolute|sticky|relative)\b/.test(backdropClassName)
      ? backdropClassName
      : `${defaultBackdrop} ${backdropClassName}`

  const node = (
    <div
      data-state={dataState}
      className={`tboat-backdrop ${resolvedBackdrop}`}
      onClick={onClose}
    >
      <div
        data-state={dataState}
        onClick={(e) => e.stopPropagation()}
        className={`${panelMotionClass} ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}

export function MotionDrawer({
  open,
  onClose,
  backdropClassName = 'fixed inset-0 z-[190] flex justify-end bg-black/22 backdrop-blur-[1.5px]',
  panelClassName = '',
  exitDurationMs = 240,
  children
}: {
  open: boolean
  onClose?: () => void
  backdropClassName?: string
  panelClassName?: string
  exitDurationMs?: number
  children: React.ReactNode
}): React.JSX.Element | null {
  const { mounted, dataState } = usePresence(open, exitDurationMs)
  if (!mounted) return null

  const node = (
    <div
      data-state={dataState}
      className={`tboat-backdrop ${backdropClassName}`}
      onClick={onClose}
    >
      <div
        data-state={dataState}
        onClick={(e) => e.stopPropagation()}
        className={`tboat-drawer-right ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}

export function MotionPopover({
  open,
  side = 'bottom',
  align = 'left',
  className = '',
  panelRef,
  exitDurationMs = 150,
  children
}: {
  open: boolean
  side?: 'top' | 'bottom'
  align?: 'left' | 'right' | 'center'
  className?: string
  panelRef?: React.Ref<HTMLDivElement>
  exitDurationMs?: number
  children: React.ReactNode
}): React.JSX.Element | null {
  const { mounted, dataState } = usePresence(open, exitDurationMs)
  if (!mounted) return null

  return (
    <div
      ref={panelRef}
      data-state={dataState}
      data-side={side}
      data-align={align}
      className={`tboat-popover-motion ${className}`}
    >
      {children}
    </div>
  )
}

export interface PortalPopoverProps {
  open: boolean
  onClose?: () => void
  anchorRef?: React.RefObject<HTMLElement | null>
  anchorEl?: HTMLElement | null
  anchorPoint?: { x: number; y: number }
  side?: 'top' | 'bottom'
  align?: 'left' | 'right' | 'center' | 'stretch'
  sideOffset?: number
  viewportMargin?: number
  minWidth?: number
  matchAnchorWidth?: boolean
  fixedPosition?: React.CSSProperties
  className?: string
  role?: string
  ariaLabel?: string
  exitDurationMs?: number
  ignoreOutsideClickSelector?: string
  children: React.ReactNode
}

/**
 * Portaled, viewport-aware, 100% opaque fixed-position popover rendered directly
 * into document.body at z-[300]+. Completely immune to parent stacking contexts,
 * overflow clipping, and CSS transform layers (like MotionCollapse).
 */
export function PortalPopover({
  open,
  onClose,
  anchorRef,
  anchorEl,
  anchorPoint,
  side = 'bottom',
  align = 'left',
  sideOffset = 6,
  viewportMargin = 8,
  minWidth,
  matchAnchorWidth = false,
  fixedPosition,
  className = '',
  role,
  ariaLabel,
  exitDurationMs = 140,
  ignoreOutsideClickSelector,
  children
}: PortalPopoverProps): React.JSX.Element | null {
  const parentScope = useContext(PortalScopeContext)
  const depth = parentScope ? parentScope.depth + 1 : 0
  const { mounted, dataState } = usePresence(open, exitDurationMs)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const childElementsRef = useRef<Set<HTMLElement>>(new Set())
  const [resolvedSide, setResolvedSide] = useState<'top' | 'bottom'>(side)
  const [coords, setCoords] = useState<{
    top?: number
    left?: number
    width?: number
    minWidth?: number
    maxHeight?: number
  } | null>(null)

  const registerElement = useCallback(
    (el: HTMLElement) => {
      childElementsRef.current.add(el)
      const unregisterParent = parentScope?.registerElement(el)
      return () => {
        childElementsRef.current.delete(el)
        unregisterParent?.()
      }
    },
    [parentScope]
  )

  const scopeValue = useMemo<PortalScopeContextValue>(
    () => ({ depth, registerElement }),
    [depth, registerElement]
  )

  const getAnchor = useCallback((): HTMLElement | null => {
    return anchorEl ?? anchorRef?.current ?? null
  }, [anchorEl, anchorRef])

  // Register this popover element with any parent PortalPopover so clicking here
  // won't dismiss the parent.
  useLayoutEffect(() => {
    if (!mounted || !panelRef.current || !parentScope) return
    return parentScope.registerElement(panelRef.current)
  }, [mounted, parentScope])

  const updatePosition = useCallback(() => {
    if (fixedPosition) return
    const panel = panelRef.current
    const rect = anchorPoint
      ? new DOMRect(anchorPoint.x, anchorPoint.y)
      : getAnchor()?.getBoundingClientRect()
    if (!rect || !panel) return
    const vw = window.innerWidth
    const vh = window.innerHeight

    const desiredWidth = matchAnchorWidth || align === 'stretch' ? rect.width : undefined
    const effectiveMinWidth =
      minWidth !== undefined
        ? Math.max(minWidth, matchAnchorWidth ? rect.width : 0)
        : matchAnchorWidth
          ? rect.width
          : undefined
    const panelWidth = Math.max(
      panel.offsetWidth || 0,
      desiredWidth || 0,
      effectiveMinWidth || 0,
      140
    )
    const panelHeight = panel.offsetHeight || 160

    const spaceBelow = vh - rect.bottom - sideOffset - viewportMargin
    const spaceAbove = rect.top - sideOffset - viewportMargin

    let nextSide: 'top' | 'bottom' = side
    if (side === 'bottom' && panelHeight > spaceBelow && spaceAbove > spaceBelow) {
      nextSide = 'top'
    } else if (side === 'top' && panelHeight > spaceAbove && spaceBelow > spaceAbove) {
      nextSide = 'bottom'
    }

    let top =
      nextSide === 'bottom'
        ? rect.bottom + sideOffset
        : rect.top - sideOffset - panelHeight

    const maxAvailableHeight = Math.max(
      120,
      (nextSide === 'bottom' ? spaceBelow : spaceAbove)
    )

    if (nextSide === 'top' && top < viewportMargin) {
      top = viewportMargin
    }
    if (nextSide === 'bottom' && top + panelHeight > vh - viewportMargin) {
      top = Math.max(viewportMargin, vh - viewportMargin - panelHeight)
    }

    let left = rect.left
    if (align === 'right') {
      left = rect.right - panelWidth
    } else if (align === 'center') {
      left = rect.left + (rect.width - panelWidth) / 2
    } else if (align === 'stretch') {
      left = rect.left
    }

    const maxLeft = Math.max(viewportMargin, vw - panelWidth - viewportMargin)
    left = Math.min(Math.max(viewportMargin, left), maxLeft)

    setResolvedSide(nextSide)
    setCoords({
      top: Math.round(top),
      left: Math.round(left),
      width: desiredWidth ? Math.round(desiredWidth) : undefined,
      minWidth: effectiveMinWidth ? Math.round(effectiveMinWidth) : undefined,
      maxHeight: Math.round(Math.min(vh - viewportMargin * 2, Math.max(panelHeight, maxAvailableHeight)))
    })
  }, [fixedPosition, anchorPoint, getAnchor, matchAnchorWidth, align, minWidth, side, sideOffset, viewportMargin])

  useLayoutEffect(() => {
    if (!open || !mounted) return
    updatePosition()
    const raf = window.requestAnimationFrame(updatePosition)
    const onScrollOrResize = () => updatePosition()
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    let ro: ResizeObserver | null = null
    if (panelRef.current && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => updatePosition())
      ro.observe(panelRef.current)
    }
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
      ro?.disconnect()
    }
  }, [open, mounted, updatePosition])

  // Escape & outside-click dismissal
  useEffect(() => {
    if (!open || !onClose) return
    ensureGlobalEscapeListener()
    const removeEscape = pushEscapeHandler(onClose)

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      const anchor = getAnchor()
      if (anchor?.contains(target)) return
      for (const childEl of childElementsRef.current) {
        if (childEl.contains(target)) return
      }
      if (
        ignoreOutsideClickSelector &&
        target instanceof Element &&
        target.closest(ignoreOutsideClickSelector)
      ) {
        return
      }
      onClose()
    }

    document.addEventListener('mousedown', onMouseDown)
    return () => {
      removeEscape()
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [open, onClose, getAnchor, ignoreOutsideClickSelector])

  if (!mounted) return null

  const positionStyle: React.CSSProperties = fixedPosition
    ? {
        position: 'fixed',
        zIndex: 300 + depth * 10,
        ...fixedPosition
      }
    : {
        position: 'fixed',
        zIndex: 300 + depth * 10,
        top: coords ? `${coords.top}px` : '-9999px',
        left: coords ? `${coords.left}px` : '-9999px',
        ...(coords?.width ? { width: `${coords.width}px` } : {}),
        ...(coords?.minWidth ? { minWidth: `${coords.minWidth}px` } : {})
      }

  const dataAlign = align === 'stretch' ? 'center' : align

  const content = (
    <PortalScopeContext.Provider value={scopeValue}>
      <div
        ref={panelRef}
        role={role}
        aria-label={ariaLabel}
        data-tboat-portal-popover="true"
        data-state={fixedPosition || coords ? dataState : 'closed'}
        data-side={resolvedSide}
        data-align={dataAlign}
        style={positionStyle}
        onClick={(e) => e.stopPropagation()}
        className={`tboat-popover-motion studio-popover titlebar-no-drag ${className}`}
      >
        {children}
      </div>
    </PortalScopeContext.Provider>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}

/**
 * Smooth height + opacity accordion powered by CSS grid-template-rows (0fr <-> 1fr).
 * Works cleanly on dynamic/streaming content without manual scrollHeight measurements.
 */
export function MotionCollapse({
  open,
  unmountOnExit = false,
  allowOverflowWhenOpen = false,
  exitDurationMs = 220,
  className = '',
  innerClassName = '',
  children
}: {
  open: boolean
  unmountOnExit?: boolean
  allowOverflowWhenOpen?: boolean
  exitDurationMs?: number
  className?: string
  innerClassName?: string
  children: React.ReactNode
}): React.JSX.Element | null {
  const { mounted, dataState } = usePresence(open, exitDurationMs)
  const [settledOpen, setSettledOpen] = useState(open)

  useEffect(() => {
    if (!allowOverflowWhenOpen) return
    if (!open) {
      setSettledOpen(false)
      return
    }
    const timer = window.setTimeout(() => setSettledOpen(true), exitDurationMs + 20)
    return () => window.clearTimeout(timer)
  }, [open, allowOverflowWhenOpen, exitDurationMs])

  if (unmountOnExit && !mounted) return null

  const state: 'open' | 'closed' = unmountOnExit ? dataState : open ? 'open' : 'closed'
  const overflowClass = allowOverflowWhenOpen && settledOpen && state === 'open' ? '!overflow-visible' : ''

  return (
    <div data-state={state} className={`tboat-collapse w-full min-w-0 grid-cols-[minmax(0,1fr)] ${className}`}>
      <div className={`tboat-collapse-inner w-full min-w-0 ${overflowClass} ${innerClassName}`}>{children}</div>
    </div>
  )
}
