// The browser's popover layer keeps the menu above scrolling tables and modal dialogs.
export function positionMenu(anchor: HTMLElement, panel: HTMLElement, matchWidth = true) {
  const place = () => {
    const rect = anchor.getBoundingClientRect()
    const above = rect.top - 16
    const below = window.innerHeight - rect.bottom - 16
    if (matchWidth) panel.style.minWidth = Math.min(window.innerWidth - 20, Math.max(rect.width, 180)) + 'px'
    panel.style.maxHeight = Math.min(350, Math.max(above, below)) + 'px'
    const flip = below < panel.offsetHeight && above > below
    const rtl = document.documentElement.dir === 'rtl'
    const alignRight = rtl
      ? rect.right - panel.offsetWidth >= 10
      : rect.left + panel.offsetWidth > window.innerWidth - 10
    const start = alignRight ? rect.right - panel.offsetWidth : rect.left
    panel.style.left = Math.max(10, Math.min(start, window.innerWidth - panel.offsetWidth - 10)) + 'px'
    panel.style.top = flip ? 'auto' : rect.bottom + 6 + 'px'
    panel.style.bottom = flip ? window.innerHeight - rect.top + 6 + 'px' : 'auto'
    panel.dataset.side = flip ? 'top' : 'bottom'
  }
  panel.style.removeProperty('width')
  place()
  // Keep the search field still when narrowing the list to shorter labels.
  if (matchWidth) panel.style.width = panel.getBoundingClientRect().width + 'px'
  const scrolled = (event: Event) => {
    if (!panel.contains(event.target as Node)) place()
  }
  window.addEventListener('resize', place)
  document.addEventListener('scroll', scrolled, true)
  return () => {
    window.removeEventListener('resize', place)
    document.removeEventListener('scroll', scrolled, true)
  }
}
