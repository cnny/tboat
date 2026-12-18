import { useLayoutEffect, useRef } from 'react'
import { ExternalLink, File, Loader2 } from 'lucide-react'
import type { FilePreviewResult } from '../../shared/types'
import { useI18n } from '../i18n'
import { formatBytes } from '../lib/utils'
import { RichMarkdown } from './RichMarkdown'
import { SandboxedHtml } from './SandboxedHtml'

export function FilePreviewBody({ preview, loadingPreview, line }: {
  preview: FilePreviewResult | null
  loadingPreview: boolean
  line?: number
}) {
  const { t } = useI18n()
  const viewport = useRef<HTMLDivElement>(null)
  const targetRow = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const container = viewport.current
    const row = targetRow.current
    if (!container || !row) return
    // The drawer can still be zero-width while opening. Scroll only its preview.
    container.scrollTop = row.offsetTop - (container.clientHeight - row.offsetHeight) / 2
  }, [preview, line, loadingPreview])
  if (!loadingPreview && preview?.ok && preview.kind === 'html' && !line && !preview.truncated) {
    return <SandboxedHtml title={preview.name} html={preview.content ?? ''} />
  }
  return (
    <div ref={viewport} className="relative min-h-0 flex-1 overflow-auto p-3">
      {loadingPreview ? (
        <div className="flex items-center justify-center gap-2 py-8 text-caption text-[var(--ink-muted)]">
          <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
          {t('inspector.files.loadingPreview')}
        </div>
      ) : !preview || !preview.ok ? (
        <div className="py-6 text-center text-caption text-[var(--ink-muted)]">
          {preview?.error || t('inspector.files.cannotPreview')}
        </div>
      ) : preview.kind === 'image' && preview.dataUrl ? (
        <div className="flex flex-col items-center gap-2">
          <img
            src={preview.dataUrl}
            alt={preview.name}
            className="max-w-full rounded-lg border border-[var(--border-hairline)]"
          />
          <span className="text-micro text-[var(--ink-muted)]">
            {formatBytes(preview.size)}
          </span>
        </div>
      ) : preview.kind === 'markdown' && !line ? (
        <RichMarkdown content={preview.content || ''} compact />
      ) : preview.kind === 'binary' ? (
        <div className="flex flex-col items-center py-8 text-center">
          <File strokeWidth={1.5} className="mb-2 size-6 text-[var(--ink-muted)]" />
          <div className="text-body-sm font-medium text-[var(--ink-primary)]">
            {preview.name}
          </div>
          <div className="mt-1 text-caption text-[var(--ink-muted)]">
            {t('inspector.files.binaryInfo', {
              size: formatBytes(preview.size) || t('inspector.files.unknownSize')
            })}
          </div>
          <button
            type="button"
            onClick={() => void window.tboat?.workspace.openInFinder(preview.path)}
            className="studio-action mt-3"
          >
            <ExternalLink strokeWidth={1.5} className="size-3.5" />
            {t('inspector.files.openInFinder')}
          </button>
        </div>
      ) : (
        <div>
          {preview.truncated && (
            <div className="mb-2 rounded-md bg-amber-500/10 px-2.5 py-1 text-micro text-amber-700 dark:text-amber-400">
              {t('inspector.files.truncatedNotice')}
            </div>
          )}
          <pre className="overflow-x-auto font-mono text-caption leading-relaxed whitespace-pre text-[var(--ink-primary)]">
            {(preview.content || '').split('\n').map((text, idx) => (
              <div
                key={idx}
                ref={line === idx + 1 ? targetRow : undefined}
                aria-current={line === idx + 1 ? 'location' : undefined}
                className="flex w-max min-w-full aria-[current=location]:bg-[var(--accent-soft)] aria-[current=location]:shadow-[inset_2px_0_var(--accent)]"
              >
                <span className={`min-w-10 shrink-0 pr-2.5 text-right select-none ${line === idx + 1 ? 'font-semibold text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]/60'}`}>
                  {idx + 1}
                </span>
                <span>{text}</span>
              </div>
            ))}
          </pre>
        </div>
      )}
    </div>
  )
}
