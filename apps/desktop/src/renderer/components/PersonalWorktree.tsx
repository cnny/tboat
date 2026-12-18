import React, { useEffect, useState } from 'react'
import { FolderOpen, GitBranch, GitCompare, GitFork, Loader2, RefreshCw, X } from 'lucide-react'
import type {
  LocalSession,
  LocalSessionSummary,
  PersonalWorktreeOptions,
  PersonalWorktreePreview
} from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'
import { StudioCheckbox, StudioSelect, StudioSwitch } from './StudioControls'

const button = 'studio-action h-8'
const primary = 'studio-action studio-primary h-8 px-3 font-medium'

export function IsolationOptions({ cwd, value, onChange, required = false, requirementSource }: {
  cwd: string
  requirementSource?: 'project' | 'worktree'
  value?: PersonalWorktreeOptions
  required?: boolean
  onChange: (next?: PersonalWorktreeOptions) => void
}) {
  const { locale } = useI18n()
  const zh = locale.startsWith('zh')
  const [branches, setBranches] = useState<string[] | null>()
  useEffect(() => {
    let active = true
    setBranches(undefined)
    void window.tboat.worktrees.branches(cwd).then(
      items => { if (active) setBranches(items) },
      () => { if (active) setBranches(null) }
    )
    return () => { active = false }
  }, [cwd])

  return (
    <div className="mt-3 space-y-2 border-t border-[var(--border-hairline)] pt-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-caption font-medium text-[var(--ink-primary)]">
            <GitBranch className="size-3.5 text-[var(--ink-muted)]" />
            {requirementSource ? (zh ? '为此标签单独分支' : 'Isolate this tab') : (zh ? '使用独立工作树' : 'Use an isolated worktree')}
          </div>
          <p className="mt-0.5 text-micro text-[var(--ink-muted)]">
            {branches === null
              ? (zh ? '需要有提交记录的 Git 仓库。' : 'Requires a Git repository with a commit.')
              : requirementSource === 'worktree'
                ? (zh ? '从需求工作树分出，合入仍回到需求工作树。阶段绑定不变。' : 'Branch off the requirement worktree and apply back to it. Keep the stage binding.')
                : requirementSource === 'project'
                  ? (zh ? '从项目目录分出，合入回到项目目录。阶段绑定不变。' : 'Branch off the project folder and apply back to it. Keep the stage binding.')
                  : (zh ? '在新分支里尝试方案，确认后再合入原目录。' : 'Try changes in a new branch, then review and apply them locally.')}
          </p>
        </div>
        {branches === undefined
          ? <Loader2 className="size-3.5 animate-spin" />
          : !required && branches !== null && <StudioSwitch checked={Boolean(value)} onChange={checked => onChange(checked ? {} : undefined)} />}
      </div>
      {value && branches && (
        <div className="space-y-2">
          <div className="flex items-center gap-3 text-caption">
            <span className="shrink-0">{zh ? '起点' : 'Base'}</span>
            <StudioSelect
              ariaLabel={zh ? '起点' : 'Base'}
              className="flex-1"
              size="md"
              align="left"
              value={value.baseBranch ?? ''}
              options={[
                { value: '', label: zh ? '当前提交 (HEAD)' : 'Current commit (HEAD)' },
                ...branches.map(branch => ({ value: branch, label: branch }))
              ]}
              onChange={baseBranch => onChange({ baseBranch: baseBranch || undefined })}
            />
          </div>
          {!value.baseBranch && (
            <StudioCheckbox
              checked={Boolean(value.copyChanges)}
              onChange={copyChanges => onChange({ copyChanges })}
              className="items-start! [&>span:first-child]:mt-0.5"
              label={<>
                {zh ? '带入未提交的工作区文本，包括新文件' : 'Include uncommitted text files, including new files'}
                <span className="mt-0.5 block text-micro text-[var(--ink-muted)]">
                  {zh ? '跳过忽略项、检测到的敏感文件、链接、二进制及超过 4 MB 的文件。' : 'Skips ignored, detected sensitive, linked, binary and over-4 MB files.'}
                </span>
              </>}
            />
          )}
        </div>
      )}
    </div>
  )
}

export function ForkWorktreeDialog({ source, historical, onClose, onFork }: {
  source: LocalSessionSummary
  historical: boolean
  onClose: () => void
  onFork: (options?: PersonalWorktreeOptions) => Promise<void>
}) {
  const zh = useI18n().locale.startsWith('zh')
  const [isolate, setIsolate] = useState<PersonalWorktreeOptions>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async () => {
    if (busy) return
    setBusy(true)
    try {
      await onFork(isolate)
      onClose()
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }
  const title = zh ? '分叉会话' : 'Fork chat'
  return (
    <MotionModal open onClose={() => { if (!busy) onClose() }} variant="dialog">
      <section role="dialog" aria-modal="true" aria-label={title} className="studio-popover w-[460px] max-w-[92vw] rounded-2xl p-5 text-[var(--ink-primary)]">
        <h2 className="flex items-center gap-2 text-title-sm font-semibold"><GitFork className="size-4" />{title}</h2>
        <p className="mt-2 truncate text-caption text-[var(--ink-secondary)]">{source.title}</p>
        <p className="truncate font-mono text-micro text-[var(--ink-muted)]" title={source.workspacePath ?? ''}>{source.workspacePath}</p>
        <IsolationOptions cwd={source.workspacePath!} value={isolate} onChange={setIsolate} />
        {(historical || !isolate) && <p className="mt-3 text-caption text-[var(--ink-secondary)]">
          {historical && (zh ? '会话截至所选消息，文件不会回到该时刻。' : 'Chat history ends at this message. Files are not rewound. ')}
          {!isolate && (zh ? '两个会话将编辑同一目录。' : 'Both chats will edit the same directory.')}
        </p>}
        {error && <p role="alert" className="mt-3 break-words text-caption text-rose-600">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={onClose} className={button}>{zh ? '取消' : 'Cancel'}</button>
          <button type="button" disabled={busy} onClick={() => void submit()} className={primary}>
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            {isolate ? (zh ? '创建独立方案' : 'Fork in worktree') : (zh ? '在原目录分叉' : 'Fork here')}
          </button>
        </div>
      </section>
    </MotionModal>
  )
}

export function WorktreeReview({ session, onClose, onRemoved }: {
  session: LocalSession
  onClose: () => void
  onRemoved: () => void
}) {
  const item = session.personalWorktree!
  const zh = useI18n().locale.startsWith('zh')
  const [peers, setPeers] = useState<Array<{ id: string; title: string; worktreeBranch?: string | null }>>([])
  const [peerId, setPeerId] = useState('')
  const [preview, setPreview] = useState<PersonalWorktreePreview>()
  const [refresh, setRefresh] = useState(0)
  const [action, setAction] = useState<'apply' | 'remove'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setError('')
    setAction(undefined)
    setPreview(undefined)
    const parentSubagentId = session.subagentMeta?.parentSessionId
    void Promise.all([
      window.tboat.agent.listSessions(),
      parentSubagentId && window.tboat.agent.listSubagentSessions
        ? window.tboat.agent.listSubagentSessions(parentSubagentId).catch(() => [])
        : Promise.resolve([])
    ]).then(([all, siblings]) => {
      if (!current) return
      const choices = new Map<string, { id: string; title: string; worktreeBranch?: string | null }>()
      for (const s of all) {
        if (s.spaceKey !== session.spaceKey || s.projectId !== session.projectId ||
            s.requirementId !== session.requirementId || s.requirementStageId !== session.requirementStageId) continue
        if (s.workspacePath === item.sourcePath && (s.id === session.peerTask?.sourceId || s.id === parentSubagentId || !choices.has(item.sourcePath))) {
          choices.set(item.sourcePath, { id: s.id, title: s.title, worktreeBranch: s.worktreeBranch })
        } else if (s.worktreePath && s.worktreePath !== item.root && s.worktreeSourcePath === item.sourcePath) {
          choices.set(s.worktreePath, { id: s.id, title: s.title, worktreeBranch: s.worktreeBranch })
        }
      }
      for (const sib of siblings) {
        if (sib.id === session.id || !sib.personalWorktree) continue
        if (sib.personalWorktree.root === item.root || sib.personalWorktree.sourcePath !== item.sourcePath) continue
        choices.set(sib.personalWorktree.root, {
          id: sib.id,
          title: sib.title,
          worktreeBranch: sib.personalWorktree.branch
        })
      }
      setPeers([...choices.values()])
    })
    void window.tboat.worktrees.compare(session.id, peerId || undefined).then(
      view => { if (current) setPreview(view) },
      err => { if (current) setError(String(err)) }
    )
    return () => { current = false }
  }, [session.id, session.projectId, session.spaceKey, session.requirementId, session.requirementStageId,
    session.peerTask?.sourceId, session.subagentMeta?.parentSessionId, item.root, item.sourcePath, peerId, refresh])

  const finish = async () => {
    if (busy || !preview || !action || peerId) return
    setBusy(true)
    try {
      await window.tboat.worktrees.finish(session.id, action, preview.revision)
      if (action === 'remove') {
        onClose()
        onRemoved()
      } else setRefresh(n => n + 1)
    } catch (err) {
      setError(String(err))
      setAction(undefined)
    } finally { setBusy(false) }
  }

  const title = zh ? '比较方案' : 'Compare worktrees'
  const canChange = !busy && !peerId && session.status !== 'running' && session.status !== 'waiting_approval'
  return (
    <MotionModal open onClose={() => { if (!busy) onClose() }} variant="dialog">
      <section role="dialog" aria-modal="true" aria-label={title}
        className="studio-popover flex max-h-[85vh] w-[820px] max-w-[94vw] flex-col overflow-hidden rounded-2xl text-caption text-[var(--ink-primary)]">
        <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] px-4 py-3">
          <GitCompare className="size-4" /><h2 className="shrink-0 text-title-sm font-semibold">{title}</h2>
          <span className="flex-1 truncate font-mono text-micro text-[var(--ink-muted)]">{item.branch}</span>
          <button className={button} title={item.root} onClick={() => void window.tboat.workspace.openInFinder(item.root)}>
            <FolderOpen className="size-3.5" />{zh ? '打开目录' : 'Show folder'}
          </button>
          <button className={button} disabled={busy} title={zh ? '刷新' : 'Refresh'} onClick={() => setRefresh(n => n + 1)}><RefreshCw className="size-3.5" /></button>
          <button className={button} disabled={busy} title={zh ? '关闭' : 'Close'} onClick={onClose}><X className="size-3.5" /></button>
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0">{zh ? '对比基准' : 'Compare with'}</span>
            <StudioSelect
              ariaLabel={zh ? '对比基准' : 'Compare with'}
              value={peerId}
              disabled={busy}
              className="max-w-[400px]"
              align="left"
              options={[
                { value: '', label: zh ? '创建或上次合入时' : 'Creation or last application' },
                ...peers.map(s => ({ value: s.id, label: s.title + ' · ' + (s.worktreeBranch || (zh ? '原工作区' : 'Original workspace')) }))
              ]}
              onChange={setPeerId}
            />
          </div>
          {preview && <span className="shrink-0 text-[var(--ink-muted)]">{zh ? `${preview.paths.length} 个文件` : `${preview.paths.length} files`}</span>}
        </div>
        {item.skipped.length > 0 && <p className="px-4 pb-2 text-amber-700 dark:text-amber-300">{zh ? '创建时已跳过 ' : 'Skipped on creation '}{item.skipped.join(', ')}</p>}
        {preview?.excluded.length ? <p className="px-4 pb-2 text-amber-700 dark:text-amber-300">{zh ? '已跳过受保护或不支持的文件，请手动处理 ' : 'Resolve skipped files manually '}{preview.excluded.join(', ')}</p> : null}
        {error && <p role="alert" className="max-h-32 overflow-auto whitespace-pre-wrap break-all px-4 pb-2 text-rose-600">{error}</p>}
        <div className="min-h-28 flex-1 overflow-auto border-y border-[var(--border-hairline)] bg-[var(--bg-subtle)]">
          {preview?.diff ? (
            <pre className="w-max min-w-full py-2 font-mono text-micro leading-5">
              {preview.diff.split('\n').map((line, i) => (
                <div key={i} className={'px-4 ' + (line.startsWith('+') ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : line.startsWith('-') ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
                  : line.startsWith('diff --git') ? 'bg-[var(--bg-hover)] font-semibold' : '')}>{line}</div>
              ))}
            </pre>
          ) : (
            <div className="flex h-28 items-center justify-center text-[var(--ink-secondary)]">
              {preview ? (preview.applied && !peerId ? (zh ? '已合入原目录，暂无新改动' : 'Applied locally. No further changes.')
                : (zh ? '未发现可比较的改动' : 'No comparable changes')) : !error && <Loader2 className="size-4 animate-spin" />}
            </div>
          )}
        </div>
        {preview && !peerId && <div className="space-y-2 px-4 py-3">
          {action === 'remove' ? (
            <div className="space-y-1 text-rose-600 dark:text-rose-400">
              <p>{zh ? '移除独立目录，所有关联会话将返回原目录。已提交的分支保留。' : 'Remove this worktree and return its chats to the original folder. Commits stay on the branch.'}</p>
              {preview.dirty.length > 0 && <p className="max-h-24 overflow-auto break-all">{zh ? '将丢弃以下未提交改动 ' : 'These uncommitted changes will be lost '}{preview.dirty.join(', ')}</p>}
            </div>
          ) : action === 'apply' ? (
            <p>{zh ? '仅将以上差异写入原目录。不会提交或暂存，补丁冲突时停止。' : 'Apply this patch to the original folder without staging or committing. Conflicts stop the operation.'}</p>
          ) : preview.removalBlocked && (
            <p className="text-amber-700 dark:text-amber-300">{zh ? '有已暂存、忽略或受保护的文件。移除目录前请先处理。' : 'Resolve staged, ignored or protected files before removal.'}</p>
          )}
          <div className="flex items-center gap-2">
            <span title={item.sourcePath} className="min-w-0 flex-1 truncate font-mono text-micro text-[var(--ink-muted)]">{item.sourcePath}</span>
            {action ? <>
              <button className={button} disabled={busy} onClick={() => setAction(undefined)}>{zh ? '取消' : 'Cancel'}</button>
              <button className={action === 'remove' ? 'studio-action h-8 bg-rose-600 text-white enabled:hover:bg-rose-700 enabled:hover:text-white' : primary} disabled={!canChange} onClick={() => void finish()}>
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                {action === 'remove' ? (zh ? '确认移除' : 'Confirm removal') : (zh ? '确认合入' : 'Apply changes')}
              </button>
            </> : <>
              <button className="studio-action studio-action-danger h-8" disabled={!canChange || preview.removalBlocked} onClick={() => setAction('remove')}>{zh ? '移除工作树' : 'Remove worktree'}</button>
              <button className="studio-action studio-action-accent h-8" disabled={!canChange || !preview.diff || !!preview.excluded.length} onClick={() => setAction('apply')}>{zh ? '合入原目录' : 'Apply to original'}</button>
            </>}
          </div>
        </div>}
      </section>
    </MotionModal>
  )
}
