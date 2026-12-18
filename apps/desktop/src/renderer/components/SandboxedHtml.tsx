import { useLayoutEffect, useRef } from 'react'

// Allow in-page interaction without granting the document access to TBoat or external resources.
const HTML_PREVIEW_HEADER = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">`

// The sandbox has an opaque origin. Report only the height needed by the inline content.
const MEASURE_BODY = `<script>
  new ResizeObserver(([entry]) => {
    parent.postMessage({ tboatContentHeight: entry.contentRect.height }, '*')
  }).observe(document.body)
</script>`

export function SandboxedHtml({ title, html, inline = false }: {
  title: string
  html: string
  inline?: boolean
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    if (!inline) return
    const resize = (event: MessageEvent) => {
      const element = frame.current
      if (!element || event.source !== element.contentWindow) return
      const height = event.data?.tboatContentHeight
      if (Number.isFinite(height) && height > 0) {
        element.style.height = `${Math.min(Math.ceil(height), 1600)}px`
      }
    }
    window.addEventListener('message', resize)
    return () => window.removeEventListener('message', resize)
  }, [inline])

  return (
    <iframe
      ref={frame}
      title={title}
      className={inline ? 'block w-full border-0' : 'min-h-0 w-full flex-1 border-0 bg-white'}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={HTML_PREVIEW_HEADER + html + (inline ? MEASURE_BODY : '')}
    />
  )
}
