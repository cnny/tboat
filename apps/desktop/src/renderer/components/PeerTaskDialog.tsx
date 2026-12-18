import { agentName } from '@tboat/protocol'
import { agentEnabled, configuredAgents } from '../../shared/agents'
import { StudioSelect } from './StudioControls'
import type { AgentKind } from '../../shared/types'
import React, { useEffect, useState } from 'react'
import { FileDiff, GitFork, Loader2 } from 'lucide-react'
import type { AiProviderStatus, AppSettings, LocalSession, PeerTaskInput, PersonalWorktreeOptions, TboatInstalledAgentInfo, WorkspaceChangesResult } from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'
import { IsolationOptions } from './PersonalWorktree'

type Selection = Extract<PeerTaskInput, { kind: 'review' }>['files'][number] & { patch: string }

export function PeerTaskDialog({ source, settings, providers, detectedAgents, onClose, onStarted }: {
  source: LocalSession
  settings: AppSettings
  providers: AiProviderStatus[]
  detectedAgents: TboatInstalledAgentInfo[]
  onClose: () => void
  onStarted: (id: string) => void
}) {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const targets = configuredAgents(settings.enabledAgents).filter(kind => kind !== source.agentType && agentEnabled(settings.enabledAgents, kind))
  const [target, setTarget] = useState<AgentKind>(() => targets.find(kind =>
    providers.some(item => item.id === kind && item.installed && item.authStatus !== 'unauthenticated')
  ) ?? targets[0] ?? (source.agentType === 'codex' ? 'antigravity' : 'codex'))
  const name = agentName(target)
  const provider = providers.find(item => item.id === target)
  const available = targets.includes(target) && (provider
    ? provider.enabled && provider.installed && provider.authStatus !== 'unauthenticated'
    : detectedAgents.some(item => item.kind === target && item.available))
  const [review, setReview] = useState(true)
  const [isolate, setIsolate] = useState<PersonalWorktreeOptions>({})
  const [changes, setChanges] = useState<WorkspaceChangesResult>()
  const [selected, setSelected] = useState<Selection[]>([])
  const [task, setTask] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let current = true
    void window.tboat.workspace.getWorkspaceChanges(source.id).then(
      result => { if (current) setChanges(result) },
      err => { if (current) setError(String(err)) }
    )
    return () => { current = false }
  }, [source.id])

  const toggle = async (path: string, area: 'working' | 'staged', existing?: Selection) => {
    setError('')
    if (existing) return setSelected(prev => prev.filter(item => item !== existing))
    setBusy(true)
    try {
      const diff = await window.tboat.workspace.getReviewDiff(source.id, { path, area })
      setSelected(prev => [...prev, { path, area, ...diff }])
    } catch (err) { setError(String(err)) }
    finally { setBusy(false) }
  }
  const submit = async () => {
    if (busy || !available) return
    setBusy(true)
    setError('')
    try {
      const input: PeerTaskInput = review
        ? { kind: 'review', target, task, files: selected.map(({ path, area, version }) => ({ path, area, version })) }
        : { kind: 'parallel', target, task, isolate }
      onStarted(await window.tboat.agent.startPeerTask(source.id, input))
    } catch (err) {
      setError(String(err))
      setBusy(false)
    }
  }
  const title = zh ? '跨引擎协作' : 'Cross-agent tasks'
  const tab = 'studio-action h-8 flex-1'
  return (
    <MotionModal open onClose={() => { if (!busy) onClose() }} variant="dialog">
      <section role="dialog" aria-modal="true" aria-label={title}
        className="studio-popover max-h-[88vh] w-[540px] max-w-[94vw] overflow-y-auto rounded-2xl p-5 text-caption text-[var(--ink-primary)]">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-title-sm font-semibold">{title}</h2>
          <StudioSelect value={target} disabled={busy || !targets.length} ariaLabel={t('session.newModal.agentLabel')}
            options={targets.map(value => ({ value, label: agentName(value) }))}
            onChange={value => { setTarget(value); setError('') }} />
        </div>
        <p className="mt-1 truncate text-[var(--ink-muted)]" title={source.workspacePath ?? ''}>{source.title} · {source.workspacePath}</p>
        {source.requirementId && <p className="mt-1 text-[var(--ink-secondary)]">
          {zh ? '结果会在当前需求阶段的新标签中打开，不自动发送到「需求沟通」。' : 'Opens in another tab of this stage. No automatic group posts.'}
        </p>}
        <fieldset disabled={busy} className="mt-4 min-w-0 space-y-3">
          <div className="flex gap-1">
            <button className={tab} aria-pressed={review} onClick={() => { setReview(true); setError('') }}>
              <FileDiff className="size-3.5" />{zh ? '只读复核' : 'Read-only review'}
            </button>
            <button className={tab} aria-pressed={!review} onClick={() => { setReview(false); setError('') }}>
              <GitFork className="size-3.5" />{zh ? '并行开发' : 'Parallel development'}
            </button>
          </div>
          {review ? <>
            <p className="text-[var(--ink-secondary)]">{zh
              ? '勾选并检查要发送的差异。复核在独立会话中进行，不挂载原项目，不带入聊天记录，自动拒绝工具授权。'
              : 'Check the patches to share. The review gets a separate chat without the project or chat history. Permission requests are denied.'}</p>
            <div className="max-h-[28vh] divide-y divide-[var(--border-hairline)] overflow-auto rounded-lg border border-[var(--border-hairline)]">
              {!changes && !error && <Loader2 className="m-3 size-4 animate-spin" />}
              {changes && (!changes.isGitRepo || !changes.changes.length) && (
                <p className="p-3 text-[var(--ink-muted)]">{zh ? '当前目录没有可复核的 Git 改动。' : 'No Git changes to review here.'}</p>
              )}
              {changes?.isGitRepo && changes.changes.map(({ path, area, conflict }) => {
                if (area === 'branch') return null
                const chosen = selected.find(item => item.path === path && item.area === area)
                return <div key={area + ':' + path}>
                  <label className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-[var(--bg-hover)]">
                    <input type="checkbox" disabled={conflict} className="accent-[var(--accent)]" checked={Boolean(chosen)}
                      onChange={() => void toggle(path, area, chosen)} />
                    <span className="flex-1 truncate font-mono" title={path}>{path}</span>
                    <span className="text-micro text-[var(--ink-muted)]">{conflict ? (zh ? '冲突' : 'Conflict') :
                      area === 'staged' ? (zh ? '已暂存' : 'Staged') : (zh ? '工作区' : 'Working')}</span>
                  </label>
                  {chosen && <pre className="max-h-40 overflow-auto bg-[var(--bg-subtle)] p-2 font-mono text-micro">{chosen.patch}</pre>}
                </div>
              })}
            </div>
          </> : <>
            <p className="text-[var(--ink-secondary)]">{zh
              ? '在独立工作树里执行下面的任务，权限为「询问」。原会话可继续工作。完成后从状态栏比较方案、选择合入。'
              : 'Run this task in its own worktree with Ask permissions. The original chat can keep working. Compare and apply from the status bar.'}</p>
            <IsolationOptions required cwd={source.workspacePath!} value={isolate} onChange={next => setIsolate(next ?? {})} />
          </>}
          <textarea className="w-full resize-y rounded-lg border border-[var(--border-control)] bg-[var(--bg-canvas)] p-2.5"
            rows={3} value={task} onChange={e => setTask(e.target.value)}
            placeholder={review ? (zh ? '复核重点（可选）' : 'Review focus (optional)') : (zh ? '交给另一个引擎的具体任务' : 'Task for the other agent')} />
        </fieldset>
        {!available && <p role="alert" className="mt-2 text-amber-600">{zh ? '请先在设置中启用并登录 ' : 'Enable and sign into '}{name}</p>}
        {error && <p role="alert" className="mt-2 break-words text-rose-600">{error}</p>}
        <div className="mt-4 flex items-center justify-end gap-2">
          <span className="mr-auto min-w-0 truncate text-micro text-[var(--ink-muted)]">
            {zh ? '发送将使用 ' : 'Uses '}{name}{zh ? ' 额度' : ' quota'} · {settings.defaultModelByAgent[target] || (zh ? '默认模型' : 'Default model')}
          </span>
          <button disabled={busy} onClick={onClose} className="h-8 rounded-lg px-3 hover:bg-[var(--bg-hover)]">{zh ? '取消' : 'Cancel'}</button>
          <button disabled={busy || !available || (review ? !selected.length : !task.trim())} onClick={() => void submit()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 font-medium text-white disabled:opacity-45">
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            {review ? (zh ? '发送复核' : 'Send for review') : (zh ? '开始并行开发' : 'Start parallel task')}
          </button>
        </div>
      </section>
    </MotionModal>
  )
}
