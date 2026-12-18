import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Ellipsis, ExternalLink, FileDiff, FolderGit2,
  GitBranch, GitPullRequest, ListTree, Loader2, Minus, Plus, RefreshCw, Search, Send, Sparkles, X
} from 'lucide-react'
import type { FileChangeRecord, LocalMessage, WorkspaceChangesResult } from '../../shared/types'
import type { ReviewArea, ReviewFile, ReviewRemoteResult } from '../../shared/git-review'
import { useI18n } from '../i18n'
import { basename } from '../lib/utils'
import { useConfirm } from './ConfirmDialog'
import { GitReviewPane, type ReviewNote } from './GitReviewPane'
import { PortalPopover } from './Motion'
import { PropertyPillSelect, StudioSelect } from './StudioControls'
import { useToast } from './Toast'

type Tab = ReviewArea | 'turn'
type Selection = { tab: Tab; path?: string }
export interface ReviewProject {
  projectId: string
  name: string
  workspacePath: string | null
}

interface Props {
  sessionId: string | null
  workspacePath: string | null
  lastTurn?: LocalMessage
  sessionChanges: FileChangeRecord[]
  focusedFilePath: string | null
  onClearFocusedFile: () => void
  reviewHost: HTMLDivElement | null
  onAppend: (text: string) => void
}

function relative(file: string, root: string | null) {
  return root && file.startsWith(root + '/') ? file.slice(root.length + 1) : file.replace(/^\.\//, '')
}

function turnChanges(message: LocalMessage | undefined, root: string | null, primary: boolean): ReviewFile[] {
  if (!message || message.role !== 'assistant') return []
  const files = new Map<string, ReviewFile>()
  const add = (name: string, diff: string | undefined, kind: ReviewFile['kind']) => {
    if (name.startsWith('/') ? !root || !name.startsWith(root + '/') : !primary) return
    const path = relative(name, root)
    const item: ReviewFile = { path, diff, kind, area: 'working', source: 'agent', updatedAt: message.createdAt }
    files.set(path, item)
  }
  for (const block of message.blocks) {
    if (block.type === 'file_change') add(block.path, block.diff, block.kind)
  }
  for (const diff of message.turnDiff?.split(/(?=^diff --git )/m) ?? []) {
    const target = /^\+\+\+ b\/(.+)$/m.exec(diff)?.[1]
    const original = /^--- a\/(.+)$/m.exec(diff)?.[1]
    const path = target || original || /^diff --git a\/(.+) b\/\1$/m.exec(diff)?.[1]
    if (path) add(path, diff, /^new file mode /m.test(diff) ? 'added' : /^deleted file mode /m.test(diff) ? 'deleted' : 'modified')
  }
  return Array.from(files.values())
}

const button = 'studio-action shrink-0'
const field = 'studio-control min-w-0 rounded-lg px-2 py-1.5 text-caption text-[var(--ink-primary)]'
const menuItem = button + ' w-full justify-start'
const iconButton = 'studio-action studio-action-icon'

function LineCounts({ additions, deletions }: Pick<ReviewFile, 'additions' | 'deletions'>) {
  if (!additions && !deletions) return null
  return (
    <span className="flex shrink-0 gap-1.5 text-micro tabular-nums">
      {!!additions && <span className="text-emerald-700 dark:text-emerald-400">+{additions}</span>}
      {!!deletions && <span className="text-rose-700 dark:text-rose-400">−{deletions}</span>}
    </span>
  )
}

export function ReviewChanges({ projects = [], ...props }: Props & { projects?: ReviewProject[] }) {
  const [selected, setSelected] = useState<string>()
  const target = props.focusedFilePath && projects.find(p => p.workspacePath && props.focusedFilePath!.startsWith(p.workspacePath + '/'))
  const active = (target && target.projectId) || projects.find(p => p.projectId === selected)?.projectId || projects[0]?.projectId
  useEffect(() => {
    if (target) setSelected(target.projectId)
  }, [target])
  if (!projects.length) return <RepositoryChanges {...props} primary />
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {projects.map((project, index) => (
        <RepositoryChanges key={project.projectId + ':' + project.workspacePath} {...props}
          projectId={project.projectId} workspacePath={project.workspacePath} primary={index === 0}
          focusedFilePath={active === project.projectId ? props.focusedFilePath : null}
          row={projects.length > 1 ? { name: project.name, active: active === project.projectId,
            select: () => setSelected(project.projectId) } : undefined} />
      ))}
    </div>
  )
}

function RepositoryChanges({
  sessionId, workspacePath, lastTurn, sessionChanges, focusedFilePath, onClearFocusedFile, reviewHost, onAppend,
  projectId, row, primary
}: Props & { projectId?: string; primary: boolean; row?: { name: string; active: boolean; select: () => void } }) {
  const { locale, t } = useI18n()
  const confirm = useConfirm()
  const zh = locale.startsWith('zh')
  const toast = useToast()
  const [filter, setFilter] = useState<Tab | 'all'>('all')
  const [collapsed, setCollapsed] = useState<Partial<Record<Tab, boolean>>>({})
  const [query, setQuery] = useState<string | null>(null)
  const [byFolder, setByFolder] = useState(false)
  const [base, setBase] = useState('')
  const [status, setStatus] = useState<WorkspaceChangesResult>()
  const [selection, setSelection] = useState<Selection>()
  const [picked, setPicked] = useState<Map<string, string> | null>(null)
  const [message, setMessage] = useState('')
  const [generating, setGenerating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notes, setNotes] = useState<ReviewNote[]>([])
  const [draft, setDraft] = useState<ReviewNote>()
  const [checks, setChecks] = useState<ReviewRemoteResult>()
  const [menu, setMenu] = useState<'branch' | 'commit' | 'more'>()
  const branchButton = useRef<HTMLButtonElement>(null)
  const commitButton = useRef<HTMLButtonElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const messageField = useRef<HTMLTextAreaElement>(null)
  const activeRow = useRef<HTMLDivElement>(null)
  const request = useRef(0)
  const last = useMemo(() => turnChanges(lastTurn, workspacePath, primary), [lastTurn, workspacePath, primary])
  const repo = status?.repository
  const refresh = useCallback(async () => {
    if (!sessionId) return
    const n = ++request.current
    setLoading(true)
    setError('')
    try {
      const result = await window.tboat.workspace.getWorkspaceChanges(sessionId, base, projectId)
      if (n !== request.current) return
      setStatus(result)
      const staged = new Map(result.changes.filter(f => f.area === 'staged').map(f => [f.path, f.indexEntry]))
      setPicked(prev => !prev || !staged.size ? null : new Map([...prev].filter(([path, version]) => staged.get(path) === version)))
    } catch (e) {
      if (n === request.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (n === request.current) setLoading(false)
    }
  }, [sessionId, base, projectId])

  useEffect(() => {
    void refresh()
    const changed = () => void refresh()
    window.addEventListener('tboat:workspace-changed', changed)
    window.addEventListener('focus', changed)
    return () => {
      ++request.current
      window.removeEventListener('tboat:workspace-changed', changed)
      window.removeEventListener('focus', changed)
    }
  }, [refresh, sessionChanges, lastTurn?.durationMs])

  useEffect(() => {
    setChecks(undefined)
  }, [repo?.head, status?.branch])

  const groups = useMemo<Record<Tab, ReviewFile[]>>(() => {
    const files = status?.changes ?? []
    return {
      staged: files.filter(f => f.area === 'staged'),
      working: files.filter(f => f.area === 'working'),
      branch: files.filter(f => f.area === 'branch'),
      turn: last
    }
  }, [status, last])
  const labels = {
    all: zh ? '所有更改' : 'All changes',
    staged: zh ? '已暂存的更改' : 'Staged changes',
    working: repo ? (zh ? '未暂存的更改' : 'Unstaged changes') : (zh ? '工作区' : 'Workspace'),
    branch: zh ? '已提交的更改' : 'Committed changes',
    turn: zh ? '本轮更改' : 'Last turn'
  }
  const tabs: Tab[] = repo ? ['staged', 'working', 'branch'] : ['working']
  const visible = (filter === 'all' ? tabs : [filter]).map(tab => {
    let files = groups[tab]
    if (query) files = files.filter(file => file.path.toLowerCase().includes(query.toLowerCase()))
    if (byFolder) files = [...files].sort((a, b) => a.path.localeCompare(b.path))
    return { tab, files }
  }).filter(group => group.files.length)
  const files = visible.flatMap(group => group.files)
  const totals = files.reduce((sum, file) => {
    sum.additions += file.additions ?? 0
    sum.deletions += file.deletions ?? 0
    return sum
  }, { additions: 0, deletions: 0 })
  const opened = selection ? groups[selection.tab].filter(file => !selection.path || file.path === selection.path) : []
  const selected = groups.staged.flatMap(file => file.indexEntry && (!picked || picked.get(file.path) === file.indexEntry)
    ? [{ path: file.path, indexEntry: file.indexEntry }] : [])
  const disabled = busy || generating || loading || !sessionId || !!error
  const canGenerate = !disabled && !groups.working.some(f => f.conflict) &&
    (groups.staged.length ? selected.length > 0 : groups.working.length > 0)
  const generateTitle = groups.staged.length
    ? (zh ? '用当前 Agent 根据勾选的暂存更改生成提交信息' : 'Draft a commit message from selected staged changes using the current agent')
    : (zh ? '用当前 Agent 根据工作区更改生成提交信息' : 'Draft a commit message from working changes using the current agent')

  useEffect(() => {
    if (!focusedFilePath || !status) return
    const path = relative(focusedFilePath, workspacePath)
    const tab = last.some(item => item.path === path) ? 'turn' : status.changes.find(item => item.path === path)?.area
    if (tab) {
      setFilter(tab === 'turn' ? 'turn' : 'all')
      setQuery(null)
      setCollapsed(prev => ({ ...prev, [tab]: false }))
      setSelection({ tab, path })
    }
    onClearFocusedFile()
  }, [focusedFilePath, workspacePath, status, last, onClearFocusedFile])

  useEffect(() => {
    if (selection && !opened.length) setSelection(undefined)
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [selection, opened.length])

  async function generate() {
    if (!canGenerate || !repo || !sessionId) return
    setGenerating(true)
    try {
      const text = await window.tboat.projects.generateCommitMessage({ sessionId, projectId, head: repo.head, branch: status.branch, selected })
      setMessage(text)
      messageField.current?.focus()
    } catch (e) {
      toast.push({ kind: 'error', title: e instanceof Error ? e.message : String(e) })
    } finally {
      setGenerating(false)
    }
  }

  const run = async (fn: () => Promise<void>) => {
    if (disabled) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      toast.push({ kind: 'error', title: e instanceof Error ? e.message : String(e) })
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  async function commit() {
    if (!repo || !sessionId || !selected.length || !message.trim()) return
    const confirmed = await confirm({
      title: zh ? '提交暂存的修改' : 'Commit staged changes',
      details: message.trim() + '\n\n' + selected.map(item => item.path).join('\n'),
      description: zh ? '仅提交以上文件中已暂存的内容。' : 'Only staged changes in the listed files will be committed.',
      confirmLabel: t('inspector.changes.commitBtn')
    })
    if (!confirmed) return
    void run(async () => {
      const result = await window.tboat.projects.gitCommit({ sessionId, projectId, head: repo.head, branch: status.branch, selected, message })
      if (!result.ok) throw new Error(result.error || t('inspector.changes.commitFailed'))
      toast.push({ kind: 'success', title: t('inspector.changes.commitSuccess'), description: result.commitHash })
      setPicked(null)
      setMessage('')
    })
  }

  async function remote(action: 'push' | 'checks') {
    const branch = status?.branch, head = repo?.head, target = repo?.pushTarget
    if (!branch || !head || !target || !sessionId) return
    if (action === 'push') {
      const confirmed = await confirm({
        title: zh ? '推送分支到远端' : 'Push branch to remote',
        details: target + '\n' + branch + ' · ' + head.slice(0, 9),
        confirmLabel: zh ? '推送' : 'Push'
      })
      if (!confirmed) return
    }
    void run(async () => {
      const data = await window.tboat.workspace.gitRemote(sessionId, { projectId, action, branch, head, target })
      if (action === 'checks') { setChecks(data); setMenu('branch') }
      else toast.push({ kind: 'success', title: zh ? '已推送至 origin' : 'Pushed to origin' })
    })
  }

  function appendNotes() {
    const intro = zh ? '请根据以下行内批注修改代码，仅处理所列问题，保留其他修改。' :
      'Address these inline review comments. Limit edits to the listed issues and preserve unrelated changes.'
    onAppend([intro, ...(row ? [workspacePath || row.name] : []), ...notes.map(n => n.path + (n.side === '-' ? ' (−)' : '') + ':' + n.line + '\n' + n.text + '\n' + n.body)].join('\n\n'))
    setNotes([])
    setSelection(undefined)
  }

  function togglePicked(file: ReviewFile, checked: boolean) {
    const next = new Map(selected.map(item => [item.path, item.indexEntry]))
    if (checked && file.indexEntry) next.set(file.path, file.indexEntry)
    else next.delete(file.path)
    setPicked(next)
  }

  function toggleStage(file: ReviewFile) {
    if (!sessionId) return
    void run(async () => {
      const { version } = await window.tboat.workspace.getReviewDiff(sessionId, { projectId, area: file.area, path: file.path })
      await window.tboat.workspace.applyReviewAction(sessionId, {
        projectId, area: file.area, path: file.path, version, action: file.area === 'working' ? 'stage' : 'unstage'
      })
    })
  }

  function askForReview(tab: Tab) {
    const scope = tab === 'branch' ? (zh ? '与 ' + repo?.base + ' 相比的分支改动' : 'branch changes since ' + repo?.base)
      : tab === 'turn' ? (zh ? '上轮 Agent 改动' : 'the last agent turn')
      : tab === 'staged' ? (zh ? '已暂存的改动' : 'the staged changes') : (zh ? '未暂存的改动' : 'the unstaged changes')
    const project = row ? (workspacePath || row.name) + '\n' : ''
    onAppend(project + (zh ? '请只读审查' + scope + '，按严重程度列出问题、文件位置与修复建议。' :
      'Review ' + scope + ' without editing. List findings by severity, with file locations and suggested fixes.'))
    setSelection(undefined)
    setMenu(undefined)
  }

  const count = new Set([...groups.working, ...groups.staged].map(file => file.path)).size
  const projectRow = row && (
    <button type="button" aria-pressed={row.active} title={[workspacePath || row.name, status?.branch].filter(Boolean).join(' · ')} onClick={row.select}
      className={'mx-2 mt-1 flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-left text-caption transition-colors ' +
        (row.active ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]')}>
      <FolderGit2 strokeWidth={1.65} className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium">{row.name}</span>
      <span className="shrink-0 text-micro tabular-nums text-[var(--ink-muted)]">
        {error ? '!' : !status ? '…' : count ? t('req.worktree.dirtyCount', { count }) : t('req.worktree.clean')}
      </span>
    </button>
  )
  if (row && !row.active) return projectRow
  const compareLabel = zh ? '比较基线' : 'Compare to'
  const branch = status?.branch
  const canPush = repo?.pushTarget && branch && repo.head
  const searchLabel = zh ? '搜索更改的文件' : 'Search changed files'
  const moreLabel = zh ? '更多操作' : 'More actions'
  const stageHint = zh ? '先暂存文件或代码块，再提交勾选的更改' : 'Stage files or hunks first, then commit the selection'
  return (
    <>{projectRow}
    <div className={'order-last flex min-w-0 flex-1 flex-col overflow-hidden text-caption text-[var(--ink-secondary)] ' +
      (row ? 'mt-2 min-h-64 border-t border-[var(--border-hairline)]' : 'min-h-0')}>
      {!repo && !row && (
        <div className="inspector-header titlebar-drag">
          <FileDiff strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
          <span className="text-body-sm font-medium text-[var(--ink-primary)]">{t('inspector.header.changes')}</span>
        </div>
      )}
      {repo && (
        <>
          <div className={row ? 'flex h-10 shrink-0 items-center gap-2 px-3' : 'inspector-header titlebar-drag'}>
            <button ref={branchButton} type="button" className="titlebar-no-drag studio-action -ml-1 min-w-0 px-1 text-body-sm font-medium text-[var(--ink-primary)]"
              onClick={() => setMenu('branch')} title={branch ?? 'HEAD'} aria-expanded={menu === 'branch'}>
              <GitBranch strokeWidth={1.5} className="size-3.5 shrink-0" />
              <span className="truncate">{branch || 'HEAD'}</span>
              <ChevronDown className="size-3 shrink-0 text-[var(--ink-muted)]" />
            </button>
            {(repo.ahead !== undefined || repo.behind !== undefined) && (
              <span className="titlebar-no-drag flex shrink-0 items-center gap-1 text-micro tabular-nums text-[var(--ink-muted)]" title={repo.upstream}>
                {repo.ahead !== undefined && <span className="flex items-center"><ArrowUp className="size-3" />{repo.ahead}</span>}
                {repo.behind !== undefined && <span className="flex items-center"><ArrowDown className="size-3" />{repo.behind}</span>}
              </span>
            )}
            {repo.github && branch && repo.head && (
              <button type="button" className="titlebar-no-drag studio-action -mr-1.5 ml-auto shrink-0"
                onClick={() => void window.tboat.app.openExternal('https://github.com/' + repo.github + '/compare/' + encodeURIComponent(branch) + '?expand=1')}>
                <GitPullRequest strokeWidth={1.5} className="size-3.5" />
                {zh ? '创建 PR' : 'Create PR'}
              </button>
            )}
          </div>
          <PortalPopover open={menu === 'branch'} onClose={() => setMenu(undefined)} anchorRef={branchButton} className="w-64 space-y-1 p-2 text-caption">
            <p className="truncate px-1 font-mono text-micro text-[var(--ink-muted)]" title={repo.pushTarget}>{repo.pushTarget || branch || 'HEAD'}</p>
            {repo.bases.length > 0 && <div className="space-y-1">
              <p className="px-1 text-[var(--ink-secondary)]">{compareLabel}</p>
              <StudioSelect ariaLabel={compareLabel} value={base} align="left"
                options={[{ value: '', label: (zh ? '自动' : 'Auto') + (!base && repo.base ? ' · ' + repo.base : '') },
                  ...repo.bases.map(value => ({ value, label: value }))]}
                onChange={next => { setBase(next); setMenu(undefined); setSelection(undefined) }} />
            </div>}
            {canPush && <button type="button" className={menuItem} disabled={disabled} onClick={() => { setMenu(undefined); remote('push') }}>
              <ArrowUp className="size-3.5" />{zh ? '推送分支' : 'Push branch'}
            </button>}
            {canPush && repo.github && <button type="button" className={menuItem} disabled={disabled} onClick={() => remote('checks')}>
              {zh ? '查看 PR 和 CI' : 'Check PR & CI'}
            </button>}
            {checks && <div className="max-h-36 overflow-auto">
              {checks.url && <button type="button" className={button} onClick={() => void window.tboat.app.openExternal(checks.url!)}>
                {checks.state}<ExternalLink className="size-3" />
              </button>}
              {checks.checks?.map((item, i) => <p key={i}>{item.name} · {item.state}</p>)}
              {!!checks.reviews?.length && <button type="button" className={button} onClick={() => {
                onAppend((zh ? '请核实以下 PR 审查意见，仅修复确认的问题。' : 'Verify these PR reviews and fix confirmed issues only.') + '\n\n' + checks.reviews!.join('\n\n'))
                setMenu(undefined)
                setSelection(undefined)
              }}>{zh ? '将审查意见加入对话' : 'Add reviews to composer'}</button>}
            </div>}
          </PortalPopover>
          <div className={`studio-control mx-3 shrink-0 rounded-xl ${row ? '' : 'mt-3'}`}>
            <textarea ref={messageField} value={message} readOnly={generating} onChange={e => setMessage(e.target.value)}
              className="block h-14 w-full bg-transparent px-2.5 pt-2 text-body-sm leading-5 text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]"
              aria-label={t('inspector.changes.commitPlaceholder')} placeholder={generating ? (zh ? '正在生成提交信息…' : 'Drafting commit message…') : t('inspector.changes.commitPlaceholder')}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && !disabled) {
                  e.preventDefault()
                  commit()
                }
              }} />
            <div className="flex items-center justify-between gap-1 px-1.5 pb-1.5">
              <button type="button" className="studio-action min-w-0 px-1.5" aria-label={generateTitle} title={generateTitle}
                disabled={!canGenerate} onClick={() => void generate()}>
                {generating ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : <Sparkles strokeWidth={1.5} className="size-3.5 shrink-0" />}
                <span className="truncate">{t('req.dispatch.aiDraftBtn')}</span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                <button type="button" className="flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent)] px-2.5 font-medium text-[var(--accent-fg)] transition-colors enabled:hover:bg-[var(--accent-hover)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-muted)]"
                  disabled={disabled || !message.trim() || !selected.length} onClick={commit} title={selected.length ? selected.map(item => item.path).join('\n') : stageHint}>
                  <Check className="size-3.5" />{t('inspector.changes.commitBtn')}{!!selected.length && <span className="tabular-nums">{selected.length}</span>}
                </button>
                <button ref={commitButton} type="button" className={iconButton + ' w-6'}
                  aria-label={zh ? '提交选项' : 'Commit options'} disabled={!groups.staged.length && !canPush}
                  aria-expanded={menu === 'commit'} onClick={() => setMenu('commit')}><ChevronDown className="size-3.5" /></button>
              </div>
            </div>
          </div>
          <PortalPopover open={menu === 'commit'} onClose={() => setMenu(undefined)} anchorRef={commitButton} align="right" className="min-w-36 p-1">
            {!!groups.staged.length && <>
              <button type="button" className={menuItem} disabled={disabled} onClick={() => { setPicked(null); setMenu(undefined) }}>{zh ? '全选已暂存文件' : 'Select all staged files'}</button>
              <button type="button" className={menuItem} disabled={disabled} onClick={() => { setPicked(new Map()); setMenu(undefined) }}>{zh ? '取消全选' : 'Deselect all'}</button>
            </>}
            {canPush && <button type="button" className={menuItem} disabled={disabled} onClick={() => { setMenu(undefined); remote('push') }}>
              <ArrowUp className="size-3.5" />{zh ? '推送分支' : 'Push branch'}
            </button>}
          </PortalPopover>
        </>
      )}
      <div className="mt-2.5 flex shrink-0 items-center gap-2 px-3">
        <PropertyPillSelect<Tab | 'all'> ariaLabel={labels.all} className="-ml-1 gap-1 px-1 text-body-sm font-medium text-[var(--ink-primary)]"
          options={(['all', ...tabs, 'turn'] as const).map(value => ({ value, label: labels[value] }))}
          value={filter} onChange={value => { setFilter(value); setSelection(undefined) }} />
        <span className="text-caption tabular-nums text-[var(--ink-muted)]">{files.length}</span>
        <LineCounts {...totals} />
        {loading && <Loader2 className="size-3 shrink-0 animate-spin" />}
        <div className="-mr-1.5 ml-auto flex items-center">
          <button type="button" className={iconButton} title={searchLabel} aria-pressed={query !== null} onClick={() => setQuery(query === null ? '' : null)}>
            <Search className="size-3.5" />
          </button>
          <button type="button" className={iconButton} title={zh ? '按文件夹分组' : 'Group by folder'}
            aria-pressed={byFolder} onClick={() => setByFolder(!byFolder)}><ListTree className="size-3.5" /></button>
          <button ref={moreButton} type="button" className={iconButton} title={moreLabel} aria-expanded={menu === 'more'} onClick={() => setMenu('more')}>
            <Ellipsis className="size-3.5" />
          </button>
        </div>
        <PortalPopover open={menu === 'more'} onClose={() => setMenu(undefined)} anchorRef={moreButton} align="right" className="min-w-40 p-1">
          <button type="button" disabled={busy || loading} className={menuItem} onClick={() => { setMenu(undefined); void refresh() }}>
            <RefreshCw className="size-3.5" />{t('inspector.changes.refresh')}
          </button>
          {visible.map(({ tab }) => <button type="button" key={tab} className={menuItem} onClick={() => askForReview(tab)}>
            {zh ? '请 AI 审查' : 'Ask AI to review'} · {labels[tab]}
          </button>)}
        </PortalPopover>
      </div>
      {query !== null && (
        <div className="inspector-input mx-3 mt-1.5 shrink-0">
          <Search strokeWidth={1.5} className="size-3.5 shrink-0" />
          <input autoFocus type="search" className="min-w-0 flex-1 bg-transparent text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]" placeholder={searchLabel} value={query}
            onKeyDown={e => { if (e.key === 'Escape') setQuery(null) }} onChange={e => setQuery(e.target.value)} />
          <button type="button" className={iconButton + ' -mr-1.5 size-5'} onClick={() => setQuery(null)} title={t('common.close')}><X className="size-3.5" /></button>
        </div>
      )}
      {error && <p className="mx-3 mt-2 max-h-20 overflow-auto break-words text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-1.5 min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {!files.length && !loading && !error && (
          <p className="py-6 text-center text-[var(--ink-muted)]">
            {query ? t('common.noMatches') : filter === 'branch' && !repo?.base ? (zh ? '暂无比较基线' : 'No comparison base')
              : filter === 'staged' ? stageHint : (zh ? '没有更改' : 'No changes')}
          </p>
        )}
        {visible.map(({ tab, files: items }) => (
          <section key={tab} className="mb-2">
            <div className="flex h-7 items-center justify-between text-[var(--ink-muted)]">
              <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-1.5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]" aria-expanded={!collapsed[tab]}
                title={tab === 'branch' ? repo?.base + '…HEAD' : undefined}
                onClick={() => setCollapsed(prev => ({ ...prev, [tab]: !prev[tab] }))}>
                {collapsed[tab] ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                <span className="truncate font-medium">{labels[tab]}</span>
                <span className="text-micro tabular-nums text-[var(--ink-muted)]">{items.length}</span>
              </button>
              <button type="button" className="studio-action studio-action-sm text-[var(--ink-muted)]" onClick={() => { setQuery(null); setSelection({ tab }) }}>
                {zh ? '查看全部' : 'View all'}
              </button>
            </div>
            {!collapsed[tab] && items.map((file, index) => {
              const name = basename(file.path)
              const folder = file.path.slice(0, file.path.lastIndexOf('/') + 1)
              const previous = items[index - 1]?.path
              const active = selection?.tab === tab && selection.path === file.path
              const color = file.conflict || file.kind === 'deleted' ? 'text-rose-700 dark:text-rose-400'
                : file.kind === 'added' ? 'text-emerald-700 dark:text-emerald-400' : 'text-[var(--ink-muted)]'
              const canStage = repo && !file.conflict && (tab === 'working' || tab === 'staged')
              return (
                <React.Fragment key={file.path}>
                  {byFolder && (!previous || folder !== previous.slice(0, previous.lastIndexOf('/') + 1)) &&
                    <p className="truncate py-1 pl-6 text-micro text-[var(--ink-muted)]" title={folder}>{folder || './'}</p>}
                  <div ref={active ? activeRow : undefined}
                    className={'flex h-7 items-center gap-1.5 rounded-lg pr-1 pl-1.5 ' + (active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]')}>
                    {file.indexEntry ? <input type="checkbox" aria-label={(zh ? '选择提交 ' : 'Include ') + file.path}
                      className="size-3 shrink-0 accent-[var(--accent)]" disabled={disabled} checked={!picked || picked.get(file.path) === file.indexEntry}
                      onChange={e => togglePicked(file, e.target.checked)} /> : <span className="w-3 shrink-0" />}
                    <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left" aria-pressed={active}
                      title={file.path} onClick={() => setSelection({ tab, path: file.path })}>
                      <span className={'w-3 shrink-0 text-center font-mono text-micro font-medium ' + color}>
                        {file.conflict ? '!' : file.kind === 'added' ? 'A' : file.kind === 'deleted' ? 'D' : 'M'}
                      </span>
                      <span className="truncate text-[var(--ink-primary)]">{name}</span>
                      {!byFolder && folder && <span className="min-w-0 flex-1 truncate text-micro text-[var(--ink-muted)]">{folder.slice(0, -1)}</span>}
                    </button>
                    <LineCounts additions={file.additions} deletions={file.deletions} />
                    {canStage ? (
                      <button type="button" className={iconButton + ' size-6'} disabled={disabled}
                        title={tab === 'working' ? (zh ? '暂存' : 'Stage') : (zh ? '取消暂存' : 'Unstage')} onClick={() => toggleStage(file)}>
                        {tab === 'working' ? <Plus className="size-3.5" /> : <Minus className="size-3.5" />}
                      </button>
                    ) : <span className="w-6 shrink-0" />}
                  </div>
                </React.Fragment>
              )
            })}
          </section>
        ))}
      </div>
      {reviewHost && sessionId && selection && opened.length > 0 && createPortal(
        <GitReviewPane key={selection.tab + ':' + (selection.path ?? '')} sessionId={sessionId} projectId={projectId} workspacePath={workspacePath}
          files={opened} label={(row ? row.name + ' · ' : '') + labels[selection.tab]} base={selection.tab === 'branch' ? repo?.base : undefined}
          useGit={!!repo && selection.tab !== 'turn'} disabled={disabled}
          onOpen={path => setSelection({ tab: selection.tab, path })} onClose={() => setSelection(undefined)} onComment={setDraft}
          onApply={action => void run(() => window.tboat.workspace.applyReviewAction(sessionId, { ...action, projectId }))} />,
        reviewHost
      )}
      {(draft || notes.length > 0) && <div className="max-h-[32%] shrink-0 space-y-1 overflow-auto px-3 py-1">
        {notes.map((note, index) => <div key={index} className="flex items-center gap-1 text-[var(--ink-secondary)]">
          <button type="button" title={note.body} className="min-w-0 flex-1 truncate text-left" onClick={() => {
            setDraft(note)
            setNotes(notes.filter(item => item !== note))
          }}>{basename(note.path)}:{note.line} · {note.body}</button>
          <button type="button" className={button} onClick={() => setNotes(notes.filter(item => item !== note))}><X className="size-3" /></button>
        </div>)}
        {draft ? <form className="flex items-center gap-1" onSubmit={event => {
          event.preventDefault()
          if (draft.body.trim()) setNotes([...notes, draft])
          setDraft(undefined)
        }}>
          <span className="text-[var(--ink-muted)]">L{draft.line}</span>
          <input className={field + ' flex-1'} autoFocus value={draft.body} placeholder={zh ? '写下修改意见' : 'Review comment'} onChange={e => setDraft({ ...draft, body: e.target.value })} />
          <button type="submit" className={button} disabled={!draft.body.trim()}><Check className="size-4" /></button>
          <button type="button" className={button} onClick={() => setDraft(undefined)}><X className="size-3" /></button>
        </form> : <button type="button" className={button} onClick={appendNotes}><Send className="size-3" />{zh ? '将批注加入当前对话' : 'Add feedback to composer'}</button>}
      </div>}
    </div></>
  )
}
