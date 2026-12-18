import React, { useEffect, useId, useRef, useState } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Code2, Copy, ExternalLink, Eye, FileText, Loader2, MousePointerClick } from 'lucide-react'
import { useI18n } from '../i18n'
import { rehypeSafeHtml, remarkDetails } from '../lib/markdown-html'
import { basename, copyText } from '../lib/utils'
import type { VisualizationPreview } from '../../shared/types'
import { parseFileLink, type FileLinkAction, type FileLinkHandler, type FileLinkTarget } from '../../shared/file-link'
import { PortalPopover } from './Motion'
import { SandboxedHtml } from './SandboxedHtml'

function fileLinkFromHref(href: string) {
  try {
    return parseFileLink(decodeURIComponent(href))
  } catch {
    return undefined
  }
}

function transformUrl(value: string, key: string): string {
  // react-markdown otherwise drops file:///... and bare names like Foo.php:277.
  return defaultUrlTransform(value) || ((key === 'href' || key === 'src') && fileLinkFromHref(value) ? value : '')
}

const FileLinkContext = React.createContext<FileLinkHandler | undefined>(undefined)
export const ChatMediaContext = React.createContext<{
  sessionId: string | null
  renderImage: (path: string) => React.ReactNode
} | undefined>(undefined)

const VISUALIZE_START = '\uE200visualize\uE202'
const VISUALIZE_END = '\uE201'

function ChatVisualization({ sessionId, path, title }: { sessionId: string; path: string; title: string }) {
  const { t } = useI18n()
  const onFileLink = React.useContext(FileLinkContext)
  const [preview, setPreview] = useState<VisualizationPreview | null>()
  useEffect(() => {
    let cancelled = false
    void window.tboat.agent.previewVisualization(sessionId, path).then(
      result => { if (!cancelled) setPreview(result) },
      () => { if (!cancelled) setPreview(null) }
    )
    return () => { cancelled = true }
  }, [sessionId, path])

  if (preview === undefined) return <Loader2 className="size-4 animate-spin" aria-label={t('inspector.files.loadingPreview')} />
  if (!preview) {
    return (
      <span className="text-caption text-[var(--ink-muted)]">
        {t('inspector.files.cannotPreview')} {' '}
        {onFileLink ? <FileLink target={{ path }} onAction={onFileLink}>{title}</FileLink> : title}
      </span>
    )
  }
  const html = `<style>${preview.css}
    :root { --font-text-md-size: 14px; background: transparent !important }
    body { margin: 0; display: flow-root }
  </style><body>${preview.html}`
  return <SandboxedHtml inline title={title} html={html} />
}

function FileLink({ target, onAction, children }: {
  target: FileLinkTarget
  onAction: FileLinkHandler
  children: React.ReactNode
}) {
  const { t } = useI18n()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const mac = navigator.platform.toLowerCase().includes('mac')
  const label = target.line ? target.path + ':' + target.line : target.path
  const close = () => setOpen(false)
  const run = (action: FileLinkAction) => {
    close()
    onAction(target, action)
  }
  const row = 'flex h-8 w-full items-center gap-2 rounded-md px-2 text-caption text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]'
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        title={label}
        className="cursor-pointer text-left text-[var(--accent-ink)] underline decoration-[var(--accent-ring)] underline-offset-3 hover:decoration-current"
        onClick={event => run(event.shiftKey && (mac ? event.metaKey : event.ctrlKey) ? 'external' : 'preview')}
        onContextMenu={event => {
          event.preventDefault()
          setOpen(true)
        }}
      >
        {children}
      </button>
      {open && (
        <PortalPopover open anchorRef={button} onClose={close} role="group" ariaLabel={label}
          className="w-max min-w-56 max-w-[min(21rem,calc(100vw-1rem))] rounded-xl p-1">
          <div className="mb-1 flex items-center gap-1 border-b border-[var(--border-hairline)] px-2 py-1 text-[var(--ink-muted)]">
            <span className="line-clamp-2 min-w-0 flex-1 font-mono text-micro break-all" title={label}>{label}</span>
            <button type="button" title={t('markdown.copyFilePath')} aria-label={t('markdown.copyFilePath')}
              className="shrink-0 rounded-md p-1.5 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              onClick={() => run('copy')}>
              <Copy className="size-3.5" />
            </button>
          </div>
          <button type="button" className={row} onClick={() => run('preview')}>
            <FileText className="size-3.5" />
            {t('markdown.openFile')}
            <kbd className="ml-auto flex items-center gap-1 text-[var(--ink-muted)]">{mac ? '⌘' : 'Ctrl'}<MousePointerClick className="size-3.5" /></kbd>
          </button>
          <button type="button" className={row} onClick={() => run('external')}>
            <ExternalLink className="size-3.5" />
            {t('markdown.openWithDefault')}
            <kbd className="ml-auto flex items-center gap-1 text-[var(--ink-muted)]">{mac ? '⇧⌘' : 'Shift+Ctrl'}<MousePointerClick className="size-3.5" /></kbd>
          </button>
        </PortalPopover>
      )}
    </>
  )
}

let mermaidSeq = 0

function MermaidBlock({ code }: { code: string }): React.JSX.Element {
  const { t } = useI18n()
  const reactId = useId()
  const [view, setView] = useState<'diagram' | 'source'>('diagram')
  const [svg, setSvg] = useState<string | null>(null)
  const [rendering, setRendering] = useState(true)
  const [renderError, setRenderError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [themeKey, setThemeKey] = useState(() => {
    if (typeof document === 'undefined') return 'light:shuimo'
    const el = document.documentElement
    return `${el.classList.contains('dark') ? 'dark' : 'light'}:${el.getAttribute('data-skin') || 'shuimo'}`
  })

  useEffect(() => {
    if (typeof document === 'undefined') return
    const syncThemeKey = () => {
      const el = document.documentElement
      setThemeKey(
        `${el.classList.contains('dark') ? 'dark' : 'light'}:${el.getAttribute('data-skin') || 'shuimo'}`
      )
    }
    const observer = new MutationObserver(syncThemeKey)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-skin']
    })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let cancelled = false
    setRendering(true)
    setRenderError(null)

    const timer = window.setTimeout(async () => {
      try {
        const mod = await import('mermaid')
        const mermaid = mod.default
        const isDark = document.documentElement.classList.contains('dark')
        const rootStyle = window.getComputedStyle(document.documentElement)
        const readVar = (name: string, fallback: string): string => {
          const val = rootStyle.getPropertyValue(name).trim()
          return val || fallback
        }
        const resolvedSans =
          rootStyle.fontFamily ||
          '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif'
        const resolvedRootPx = Number.parseFloat(rootStyle.fontSize) || 16
        const mermaidFontSize = `${Math.round(resolvedRootPx * 0.8125)}px`

        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
          themeVariables: {
            primaryColor: readVar('--bg-card', isDark ? '#141d28' : '#f8fafc'),
            primaryBorderColor: readVar('--border-control', isDark ? '#2b3c4f' : '#d4dce4'),
            primaryTextColor: readVar('--ink-primary', isDark ? '#edf3f8' : '#0f1a24'),
            lineColor: readVar('--ink-muted', isDark ? '#7c93a8' : '#586b7e'),
            secondaryColor: readVar('--bg-subtle', isDark ? '#1b2634' : '#f1f5f8'),
            tertiaryColor: readVar('--bg-canvas', isDark ? '#0f161f' : '#ffffff'),
            edgeLabelBackground: readVar('--bg-elevated', isDark ? '#182330' : '#ffffff'),
            fontFamily: resolvedSans,
            fontSize: mermaidFontSize
          },
          flowchart: {
            curve: 'basis',
            padding: 14,
            nodeSpacing: 36,
            rankSpacing: 44
          }
        })
        mermaidSeq += 1
        const renderId = `tboat-mmd-${reactId.replace(/[^a-zA-Z0-9]/g, '')}-${mermaidSeq}`
        const result = await mermaid.render(renderId, code.trim())
        if (!cancelled) {
          setSvg(result.svg)
          setRenderError(null)
        }
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : t('markdown.mermaidRenderFailed'))
        }
      } finally {
        if (!cancelled) setRendering(false)
      }
    }, 120)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [code, themeKey, reactId])

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(code)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }

  return (
    <div className="studio-inset my-3.5 overflow-hidden">
      <div className="flex items-center justify-between px-3.5 pt-2 text-micro text-[var(--ink-muted)]">
        <span className="font-medium text-[var(--ink-secondary)]">
          {t('markdown.mermaidHeader')}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setView((v) => (v === 'diagram' ? 'source' : 'diagram'))}
            className="studio-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {view === 'diagram' ? <Code2 className="size-3" /> : <Eye className="size-3" />}
            <span>
              {view === 'diagram' ? t('markdown.mermaidSource') : t('markdown.mermaidDiagram')}
            </span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="studio-action studio-action-sm"
          >
            {copied ? (
              <Check key="ok" className="animate-pop-in size-3 text-emerald-500" />
            ) : (
              <Copy key="cp" className="size-3" />
            )}
            <span>{copied ? t('common.copied') : t('common.copy')}</span>
          </button>
        </div>
      </div>

      {view === 'source' || renderError ? (
        <div key="mermaid-src" className="animate-tab-enter">
          {renderError && view === 'diagram' && (
            <div className="border-b border-[var(--border-hairline)] px-3 py-1.5 text-micro text-[var(--ink-muted)]">
              {t('markdown.mermaidFallback')}
            </div>
          )}
          <pre className="overflow-x-auto p-3.5 text-caption leading-relaxed text-[var(--ink-primary)]">
            <code>{code}</code>
          </pre>
        </div>
      ) : rendering && !svg ? (
        <div className="tboat-dot-grid flex items-center justify-center gap-2 py-8 text-caption text-[var(--ink-muted)]">
          <Loader2 className="size-3.5 animate-spin" />
          <span className="tboat-shimmer-text">{t('markdown.mermaidRendering')}</span>
        </div>
      ) : (
        <div
          key="mermaid-svg"
          className="animate-tab-enter tboat-dot-grid flex justify-center overflow-x-auto px-4 py-5 [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg || '' }}
        />
      )}
    </div>
  )
}

function CodeBlock({ language, code }: { language: string; code: string }): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)

  if (language.toLowerCase() === 'mermaid') {
    return <MermaidBlock code={code} />
  }

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(code)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }

  const isDiff = language.toLowerCase() === 'diff'
  const diffLines = isDiff ? code.split('\n') : null
  const diffStats = diffLines
    ? diffLines.reduce(
        (acc, line) => {
          if (line.startsWith('+') && !line.startsWith('+++')) acc.add += 1
          else if (line.startsWith('-') && !line.startsWith('---')) acc.del += 1
          return acc
        },
        { add: 0, del: 0 }
      )
    : null

  return (
    <div className="studio-inset my-3.5 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3.5 pt-2 text-caption text-[var(--ink-muted)]">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="truncate font-mono text-caption text-[var(--ink-secondary)]">
            {language || 'text'}
          </span>
          {diffStats && (diffStats.add > 0 || diffStats.del > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-micro font-medium tabular-nums">
              {diffStats.add > 0 && (
                <span className="text-emerald-600 dark:text-emerald-400">+{diffStats.add}</span>
              )}
              {diffStats.del > 0 && (
                <span className="text-rose-600 dark:text-rose-400">-{diffStats.del}</span>
              )}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="studio-action studio-action-sm shrink-0"
        >
          {copied ? (
            <Check key="ok" className="animate-pop-in size-3 text-emerald-500" />
          ) : (
            <Copy key="cp" className="size-3" />
          )}
          <span>{copied ? t('common.copied') : t('common.copy')}</span>
        </button>
      </div>
      {diffLines ? (
        <pre className="overflow-x-auto py-1.5 font-mono text-caption leading-[1.65] tabular-nums text-[var(--ink-primary)]">
          <code className="grid min-w-max">{diffLines.map((line, index) => {
            const isAdd = line.startsWith('+') && !line.startsWith('+++')
            const isDel = line.startsWith('-') && !line.startsWith('---')
            return (
              <span
                key={index}
                className={`flex px-2.5 ${
                  isAdd
                    ? 'bg-emerald-500/[0.10] dark:bg-emerald-400/[0.12]'
                    : isDel
                      ? 'bg-rose-500/[0.09] dark:bg-rose-400/[0.12]'
                      : ''
                }`}
              >
                <span className="w-7 shrink-0 pr-2 text-right text-micro text-[var(--ink-muted)]/60 select-none">
                  {index + 1}
                </span>
                <span className={`w-4 shrink-0 text-center select-none ${
                  isAdd
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : isDel
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-transparent'
                }`}>
                  {isAdd ? '+' : isDel ? '-' : ' '}
                </span>
                <span className="pr-3 whitespace-pre">
                  {(isAdd || isDel ? line.slice(1) : line) || ' '}
                </span>
              </span>
            )
          })}</code>
        </pre>
      ) : (
        <pre className="overflow-x-auto px-3.5 pt-1.5 pb-3.5 font-mono text-caption leading-[1.65] text-[var(--ink-primary)]">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

function CopyableTable({ children }: { children?: React.ReactNode }): React.JSX.Element {
  const { t } = useI18n()
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [copied, setCopied] = useState(false)

  const handleCopyTable = async (): Promise<void> => {
    const table = tableRef.current
    if (!table) return
    const rows = Array.from(table.querySelectorAll('tr')).map((tr) =>
      Array.from(tr.querySelectorAll('th, td'))
        .map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim())
        .join('\t')
    )
    const ok = await copyText(rows.join('\n'))
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }
  }

  return (
    <div className="group/table relative my-3 overflow-hidden">
      <button
        type="button"
        onClick={() => void handleCopyTable()}
        className="studio-action studio-action-sm absolute top-1.5 right-1.5 z-10 bg-[var(--bg-elevated)] opacity-0 transition-opacity group-hover/table:opacity-100 focus-visible:opacity-100"
      >
        {copied ? (
          <Check key="ok" className="animate-pop-in size-3 text-emerald-500" />
        ) : (
          <Copy key="cp" className="size-3" />
        )}
        <span>{copied ? t('common.copied') : t('markdown.copyTable')}</span>
      </button>
      <div className="overflow-x-auto">
        <table ref={tableRef} className="!my-0">
          {children}
        </table>
      </div>
    </div>
  )
}

const markdownComponents: Components = {
  p: function MarkdownParagraph({ children }) {
    const media = React.useContext(ChatMediaContext)
    // Only a standalone assistant reference is executable. Code examples stay literal.
    if (media?.sessionId && typeof children === 'string' && children.startsWith(VISUALIZE_START)) {
      if (!children.includes(VISUALIZE_END)) return null // Still streaming the reference.
      if (children.endsWith(VISUALIZE_END)) {
        try {
          const ref = JSON.parse(children.slice(VISUALIZE_START.length, -1))
          if (typeof ref?.path === 'string' && ref.path) {
            const title = typeof ref.title === 'string' && ref.title || basename(ref.path)
            return <ChatVisualization key={media.sessionId + ref.path} sessionId={media.sessionId} path={ref.path} title={title} />
          }
        } catch {
          // Keep malformed references readable as ordinary Markdown.
        }
      }
    }
    return <p>{children}</p>
  },
  img: function MarkdownImage({ src, alt, title }) {
    const renderImage = React.useContext(ChatMediaContext)?.renderImage
    if (!src) return <>{alt}</>
    const target = renderImage && typeof src === 'string' && fileLinkFromHref(src)
    if (target && renderImage) return renderImage(target.path)
    return <img src={src} alt={alt} title={title} />
  },
  pre: ({ children, node }) => {
    const code = node?.children.length === 1 ? node.children[0] : undefined
    if (code?.type === 'element' && code.tagName === 'code') {
      const text = code.children[0]
      if (!text || (text.type === 'text' && code.children.length === 1)) {
        const language = /language-([\w-]+)/.exec(String(code.properties.className || ''))?.[1] || ''
        return <CodeBlock language={language} code={text?.value.replace(/\n$/, '') ?? ''} />
      }
    }
    return <pre className="studio-inset my-3 overflow-x-auto p-3.5 font-mono text-caption">{children}</pre>
  },
  table: ({ children }) => <CopyableTable>{children}</CopyableTable>,
  code: function MarkdownCode({ children }) {
    const onFileLink = React.useContext(FileLinkContext)
    const { t } = useI18n()
    const rawText = String(children).replace(/\n$/, '')
    const target = onFileLink && !rawText.includes(' ') && parseFileLink(rawText)
    if (target && onFileLink) {
      return (
        <button
          type="button"
          onClick={() => onFileLink(target)}
          title={t('markdown.previewFile', { path: rawText })}
          className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-hairline)]/70 bg-[var(--bg-subtle)] px-1.5 py-0.5 align-baseline font-mono text-caption text-[var(--ink-secondary)] no-underline transition-[background-color,color,border-color] duration-150 hover:border-[var(--border-active)] hover:bg-[var(--bg-active)] hover:text-[var(--accent-ink)]"
        >
          <FileText className="size-3 shrink-0 opacity-70" />
          <span className="truncate">{rawText}</span>
        </button>
      )
    }
    return <code className="tboat-inline-code">{children}</code>
  },
  a: function MarkdownLink({ href, children }) {
    const onFileLink = React.useContext(FileLinkContext)
    if (!href) return <>{children}</>
    const target = href && onFileLink && fileLinkFromHref(href)
    // A code-formatted label belongs to its link, not to a second nested button.
    const label = <FileLinkContext.Provider value={undefined}>{children}</FileLinkContext.Provider>
    if (target && onFileLink) {
      return <FileLink target={target} onAction={onFileLink}>{label}</FileLink>
    }
    return (
      <a
        href={href}
        onClick={event => {
          if (href && /^https?:\/\//i.test(href) && window.tboat?.app?.openExternal) {
            event.preventDefault()
            void window.tboat.app.openExternal(href)
          }
        }}
        target="_blank"
        rel="noreferrer"
        className="text-[var(--accent-ink)] underline decoration-[var(--border-active)] underline-offset-3 transition-colors hover:decoration-[var(--accent-ink)]"
      >
        {label}
      </a>
    )
  }
}

export function RichMarkdown({
  content,
  compact = false,
  className = '',
  onFileLink
}: {
  content: string
  compact?: boolean
  className?: string
  onFileLink?: FileLinkHandler
}): React.JSX.Element {
  return (
    <div className={`tboat-prose ${compact ? 'tboat-prose-compact' : ''} ${className}`}>
      <FileLinkContext.Provider value={onFileLink}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkDetails]}
          rehypePlugins={[rehypeSafeHtml]}
          urlTransform={onFileLink ? transformUrl : defaultUrlTransform}
          components={markdownComponents}
        >
          {content || ''}
        </ReactMarkdown>
      </FileLinkContext.Provider>
    </div>
  )
}
