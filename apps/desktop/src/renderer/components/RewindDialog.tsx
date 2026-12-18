import React, { useEffect, useState } from 'react'
import { ChevronRight, Loader2, RotateCcw, X } from 'lucide-react'
import type { RewindOptions, RewindPreview } from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'

type Props = {
  sessionId: string
  messageId: string
  text: string
  onClose: () => void
  onRewind: (messageId: string, options: RewindOptions) => Promise<boolean>
}

export function RewindDialog({ sessionId, messageId, text, onClose, onRewind }: Props) {
  const { locale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const [preview, setPreview] = useState<RewindPreview>()
  const [mode, setMode] = useState<RewindOptions['mode']>('chat')
  const [selected, setSelected] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    setPreview(undefined)
    setFailed(false)
    void window.tboat.agent.previewRewind(sessionId, messageId).then(data => {
      if (!active) return
      setPreview(data)
      setSelected(data.files.filter(f => !f.reason).map(f => f.path))
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [sessionId, messageId, reload])

  const files = preview?.files ?? []
  const safe = files.filter(f => !f.reason)
  const blocked = files.length - safe.length
  const choices = [
    { mode: 'chat', label: zh ? '仅回退对话' : 'Chat only', disabled: false },
    { mode: 'code', label: zh ? '仅还原代码' : 'Code only', disabled: !safe.length },
    { mode: 'both', label: zh ? '同时回退' : 'Chat and code', disabled: !safe.length || blocked > 0 }
  ] as const
  const paths = mode === 'both' ? safe.map(f => f.path) : selected
  const canApply = mode === 'chat' || (preview && paths.length > 0 && (mode !== 'both' || !blocked))

  async function apply() {
    if (pending || !canApply) return
    setPending(true)
    try {
      const done = await onRewind(messageId, mode === 'chat'
        ? { mode } : { mode, revision: preview!.revision, paths })
      if (done) onClose()
      else setReload(n => n + 1)
    } catch {
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  return (
    <MotionModal open onClose={pending ? undefined : onClose}
      panelClassName="studio-popover flex w-[min(580px,94vw)] max-h-[82vh] flex-col overflow-hidden rounded-2xl">
      <div className="flex items-center gap-2 px-5 pt-4 text-[var(--ink-primary)]">
        <RotateCcw className="size-4 text-[var(--accent-ink)]" />
        <h2 className="flex-1 text-body font-semibold">{zh ? '回到这轮对话之前' : 'Rewind to before this turn'}</h2>
        <button type="button" disabled={pending} onClick={onClose} aria-label={t('common.cancel')}
          className="rounded-md p-1 hover:bg-[var(--bg-hover)]"><X className="size-4" /></button>
      </div>
      <p className="truncate px-5 pt-1 text-caption text-[var(--ink-muted)]">{text}</p>
      <div className="mx-5 mt-4 grid grid-cols-3 gap-1">
        {choices.map(item => (
          <button key={item.mode} type="button" disabled={pending || item.disabled}
            aria-pressed={mode === item.mode} onClick={() => setMode(item.mode)}
            className="studio-action h-8 px-1">
            {item.label}
          </button>
        ))}
      </div>
      <p className="px-5 py-3 text-caption leading-relaxed text-[var(--ink-secondary)]">
        {mode === 'chat'
          ? (zh ? '移除此轮及之后的消息，将原问题放回输入框。所有文件保持不变。' : 'Remove this turn and later messages. The prompt returns to the composer. Files stay unchanged.')
          : mode === 'code'
            ? (zh ? '撤销此轮及之后对所选文件的改动，保留全部消息。' : 'Restore the selected files to before this turn. Keep all messages.')
            : (zh ? '移除此轮及之后的消息，同时还原下列全部文件。' : 'Remove this turn and later messages, and restore all files below.')}
      </p>
      {failed ? (
        <button type="button" className="mx-5 mb-3 text-left text-caption text-[var(--accent-ink)]"
          onClick={() => setReload(n => n + 1)}>{zh ? '无法读取预览，点击重试' : 'Could not load preview. Try again'}</button>
      ) : !preview ? (
        <Loader2 className="mx-5 mb-3 size-4 animate-spin text-[var(--ink-muted)]" />
      ) : files.length > 0 ? (
        <div className="mx-5 mb-3 min-h-0 overflow-auto rounded-xl border border-[var(--border-hairline)]">
          {files.map(file => (
            <div key={file.path} className="flex items-start gap-2 border-b border-[var(--border-hairline)] px-3 py-2 last:border-0">
              {mode === 'code' && <input type="checkbox" aria-label={file.path}
                className="mt-1 accent-[var(--accent)]" checked={selected.includes(file.path)}
                disabled={pending || Boolean(file.reason)}
                onChange={e => setSelected(e.target.checked ? [...selected, file.path] : selected.filter(f => f !== file.path))} />}
              <details className="group min-w-0 flex-1">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-caption [&::-webkit-details-marker]:hidden">
                  {file.diff && <ChevronRight className="size-3 shrink-0 text-[var(--ink-muted)] group-open:rotate-90" />}
                  <span className="min-w-0 flex-1 break-all text-[var(--ink-primary)]">{file.path}</span>
                  <span className={'shrink-0 text-micro ' + (file.reason ? 'text-amber-600' : 'text-[var(--ink-secondary)]')}>
                    {file.reason === 'changed' ? (zh ? '改动冲突，保留' : 'Conflict · kept')
                      : file.reason ? (zh ? '无法验证，保留' : 'Unverified · kept')
                        : mode === 'chat' ? (zh ? '保留' : 'Kept')
                          : file.action === 'delete' ? (zh ? '删除新增' : 'Delete')
                            : file.action === 'create' ? (zh ? '恢复删除' : 'Recreate') : (zh ? '还原修改' : 'Restore')}
                  </span>
                </summary>
                {file.diff && <pre className="mt-2 overflow-x-auto rounded-lg bg-[var(--bg-subtle)] p-2 text-micro">
                  {file.diff.split('\n').map((line, i) => <div key={i} className={line.startsWith('+')
                    ? 'text-emerald-600' : line.startsWith('-') ? 'text-rose-600' : 'text-[var(--ink-muted)]'}>{line}</div>)}
                </pre>}
              </details>
            </div>
          ))}
        </div>
      ) : (
        <p className="px-5 pb-3 text-caption text-[var(--ink-muted)]">
          {zh ? '没有可还原的文件记录。' : 'No recorded file changes to restore.'}
        </p>
      )}
      {preview && <p className="px-5 pb-4 text-micro leading-relaxed text-[var(--ink-muted)]">
        {zh ? '仅还原 Agent 明确报告且校验通过的 Git 工作区文本文件。不会修改暂存区或未记录的终端改动。' :
          'Only verified text edits reported by the agent are restorable. Staged changes and unreported terminal edits stay untouched.'}
      </p>}
      <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] px-5 py-3">
        <button type="button" disabled={pending} onClick={onClose}
          className="rounded-lg px-3 py-1.5 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]">{t('common.cancel')}</button>
        <button type="button" disabled={pending || !canApply} onClick={() => void apply()}
          className="flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-caption font-medium text-white disabled:opacity-45">
          {pending && <Loader2 className="size-3 animate-spin" />}
          {mode === 'chat' ? (zh ? '回退对话' : 'Rewind chat')
            : mode === 'code' ? (zh ? '还原 ' + paths.length + ' 个文件' : 'Restore files (' + paths.length + ')')
              : (zh ? '回退对话和代码' : 'Rewind chat and code')}
        </button>
      </div>
    </MotionModal>
  )
}
