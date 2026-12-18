import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, FileCode2, Loader2, MessageSquarePlus, Minus, Plus, RotateCcw, X } from 'lucide-react'
import type { FilePreviewResult } from '../../shared/types'
import type { ReviewAction, ReviewDiff, ReviewFile } from '../../shared/git-review'
import { useI18n } from '../i18n'
import { basename } from '../lib/utils'
import { useConfirm } from './ConfirmDialog'
import { FilePreviewBody } from './FilePreviewBody'

export type ReviewNote = { path: string; line: number; text: string; side: string; body: string }

interface Props {
  projectId?: string
  sessionId: string
  workspacePath: string | null
  files: ReviewFile[]
  label: string
  base?: string
  useGit: boolean
  disabled: boolean
  onApply: (action: ReviewAction) => void
  onComment: (note: ReviewNote) => void
  onOpen: (path: string) => void
  onClose: () => void
}

function diffRows(patch: string) {
  let hunk = -1, left = 1, right = 1
  return patch.split('\n').flatMap(raw => {
    const heading = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (heading) {
      left = Number(heading[1])
      right = Number(heading[2])
      hunk++
      return [{ hunk, side: '@', line: 0, text: raw }]
    }
    if (hunk < 0 && /^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode)/.test(raw)) return []
    if (!raw || raw.startsWith('\\ No newline')) return []
    const side = raw[0]
    const line = side === '-' ? left++ : right++
    if (side !== '+' && side !== '-') left++
    return [{ hunk, side, line, text: raw }]
  })
}

const button = 'inline-flex shrink-0 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-35'

function WorkingFile({ root, path }: { root: string; path: string }) {
  const [preview, setPreview] = useState<FilePreviewResult | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    void window.tboat.workspace.readFilePreview(root, path).then(result => {
      if (!cancelled) setPreview(result)
    }).catch(e => {
      if (!cancelled) setError(e instanceof Error ? e.message : String(e))
    })
    return () => { cancelled = true }
  }, [root, path])
  return error ? <p className="p-3 text-rose-600">{error}</p>
    : <FilePreviewBody preview={preview} loadingPreview={!preview} />
}

type DiffProps = Omit<Props, 'files' | 'onClose'> & { file: ReviewFile; multiple: boolean }

function FileDiff({ file, multiple, label, sessionId, projectId, workspacePath, base, useGit, disabled, onApply, onComment, onOpen }: DiffProps) {
  const { locale, t } = useI18n()
  const confirm = useConfirm()
  const zh = locale.startsWith('zh')
  const [preview, setPreview] = useState<ReviewDiff>()
  const [error, setError] = useState('')
  const [showFile, setShowFile] = useState(false)
  const section = useRef<HTMLElement>(null)
  const working = useGit && file.area === 'working'
  const staged = useGit && file.area === 'staged'
  const editable = (working || staged) && !file.conflict
  const actionLabel = staged ? (zh ? '取消暂存' : 'Unstage') : (zh ? '暂存' : 'Stage')
  const discardLabel = file.untracked ? (zh ? '移到废纸篓' : 'Move to Trash') : (zh ? '撤销' : 'Discard')

  useEffect(() => {
    if (!useGit || file.conflict) return
    let cancelled = false
    const load = () => {
      setError('')
      void window.tboat.workspace.getReviewDiff(sessionId, { projectId, area: file.area, path: file.path, base })
        .then(result => { if (!cancelled) setPreview(result) })
        .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
    }
    // In "View all", only request patches for files that reach the viewport.
    setPreview(undefined)
    const observer = multiple ? new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer?.disconnect()
        load()
      }
    }) : null
    if (observer) observer.observe(section.current!)
    else load()
    return () => { cancelled = true; observer?.disconnect() }
  }, [sessionId, projectId, file, base, useGit, multiple])

  const patch = preview?.patch ?? file.diff ?? ''
  const rows = useMemo(() => diffRows(patch), [patch])
  const canHunk = editable && preview && file.kind === 'modified' && !/^(old mode|new mode) /m.test(patch)
  async function apply(action: ReviewAction['action'], hunk?: number) {
    if (!preview || !editable) return
    if (action === 'discard') {
      const scope = hunk == null ? file.path : file.path + ' · ' + (zh ? '代码块 ' : 'Hunk ') + (hunk + 1)
      const confirmed = await confirm({
        title: file.untracked
          ? (zh ? '将未跟踪文件移到废纸篓' : 'Move untracked file to Trash')
          : (zh ? '撤销未暂存的修改' : 'Discard unstaged changes'),
        details: scope,
        description: file.untracked ? undefined : (zh
          ? '手动编辑的内容也会被撤销，无法通过 Git 恢复。'
          : 'This includes manual edits. Git cannot recover these changes.'),
        confirmLabel: discardLabel,
        danger: true
      })
      if (!confirmed) return
    }
    onApply({ path: file.path, area: file.area, action, version: preview.version, hunk })
  }

  return (
    <section ref={section} className={multiple ? 'mb-3 min-h-28 overflow-hidden rounded-lg border border-[var(--border-hairline)]' : 'flex min-h-0 flex-1 flex-col'}>
      <div className="flex min-h-9 shrink-0 items-center gap-1 border-b border-[var(--border-hairline)] px-3 py-1">
        {multiple ? (
          <button type="button" className="min-w-0 flex-1 truncate text-left font-medium hover:underline" title={file.path} onClick={() => onOpen(file.path)}>
            {file.path}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[var(--ink-muted)]" title={file.path}>{file.path.includes('/') ? file.path : label}</span>
        )}
        {!multiple && workspacePath && file.kind !== 'deleted' && <>
          <div className="flex gap-0.5">
            <button type="button" className="studio-action h-6 px-1.5" aria-pressed={!showFile} onClick={() => setShowFile(false)}>{zh ? '差异' : 'Diff'}</button>
            <button type="button" className="studio-action h-6 px-1.5" aria-pressed={showFile} onClick={() => setShowFile(true)}>{zh ? '工作区文件' : 'Working file'}</button>
          </div>
          <button type="button" className={button} title={t('inspector.files.revealInFinder')}
            onClick={() => void window.tboat.workspace.openInFinder(workspacePath + '/' + file.path)}><ExternalLink className="size-3.5" /></button>
        </>}
        {editable && !showFile && <>
          <button type="button" className={button} disabled={!preview || disabled} onClick={() => apply(staged ? 'unstage' : 'stage')}>
            {staged ? <Minus className="size-3" /> : <Plus className="size-3" />}{actionLabel}
          </button>
          {working && <button type="button" className={button + ' hover:text-red-600'} disabled={!preview || disabled} title={discardLabel} onClick={() => apply('discard')}>
            <RotateCcw className="size-3.5" />
          </button>}
        </>}
      </div>
      {showFile && workspacePath ? <WorkingFile root={workspacePath} path={file.path} /> : (
        <div className="min-h-0 flex-1 overflow-auto font-mono text-caption leading-[1.7] tabular-nums">
          {error ? <p className="p-3 text-rose-600 dark:text-rose-400">{error}</p>
            : file.conflict ? <p className="p-3">{zh ? '请先解决合并冲突。' : 'Resolve this conflict first.'}</p>
            : useGit && !preview ? <Loader2 className="m-4 size-4 animate-spin text-[var(--ink-muted)]" />
            : !rows.length && <p className="p-3 text-[var(--ink-muted)]">{patch || t('inspector.changes.noDiff')}</p>}
          {rows.map((row, i) => row.side === '@'
            ? <div key={i} className="sticky left-0 flex min-h-7 items-center gap-1 bg-[var(--bg-subtle)] px-2 text-micro text-[var(--ink-muted)]">
                <span className="min-w-0 flex-1 truncate" title={row.text}>{row.text}</span>
                {canHunk && <>
                  <button type="button" className={button} disabled={disabled} onClick={() => apply(staged ? 'unstage' : 'stage', row.hunk)}>
                    {actionLabel}{zh ? '此块' : ' hunk'}
                  </button>
                  {working && <button type="button" className={button} disabled={disabled} title={zh ? '撤销此块' : 'Discard hunk'}
                    onClick={() => apply('discard', row.hunk)}><RotateCcw className="size-3" /></button>}
                </>}
              </div>
            : <div key={i} className={'group flex min-w-full w-max items-center pr-3 ' +
              (row.side === '+' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : row.side === '-' ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300' : '')}>
                <button type="button" className="sticky left-0 mr-2 flex w-12 shrink-0 items-center justify-end gap-1 rounded pr-1 text-micro text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-ink)]"
                  title={zh ? '添加行内批注' : 'Add inline comment'}
                  onClick={() => onComment({ path: file.path, side: row.side, text: row.text, line: row.line, body: '' })}>
                  <MessageSquarePlus className="size-3 opacity-0 group-hover:opacity-100" />{row.line}
                </button>
                <span className="whitespace-pre">{row.text}</span>
              </div>)}
        </div>
      )}
    </section>
  )
}

export function GitReviewPane({ files, onClose, ...props }: Props) {
  const { t } = useI18n()
  const multiple = files.length > 1
  const title = multiple ? props.label + ' · ' + files.length : basename(files[0].path)
  return (
    <div className="flex h-full min-w-0 flex-col bg-[var(--bg-canvas)] text-caption text-[var(--ink-primary)]"
      onKeyDown={e => { if (e.key === 'Escape') onClose() }}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] px-3">
        <FileCode2 className="size-4 shrink-0 text-[var(--ink-muted)]" />
        <strong className="truncate text-body-sm font-medium" title={title}>{title}</strong>
        {!multiple && <span className="shrink-0 text-[var(--ink-muted)]">{props.label}</span>}
        {props.base && <span className="truncate font-mono text-micro text-[var(--ink-muted)]" title={props.base}>{props.base}…HEAD</span>}
        <button type="button" className={button + ' ml-auto'} title={t('inspector.files.closePreview')} onClick={onClose}><X className="size-4" /></button>
      </div>
      <div className={multiple ? 'min-h-0 flex-1 overflow-auto p-3' : 'flex min-h-0 flex-1 flex-col'}>
        {files.map(file => <FileDiff key={file.path} {...props} file={file} multiple={multiple} />)}
      </div>
    </div>
  )
}
