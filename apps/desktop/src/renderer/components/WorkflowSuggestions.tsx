import { useEffect, useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, GitPullRequest, ListChecks, Send, X } from 'lucide-react'
import { getStageAssigneeIds, type Requirement, type RequirementStage } from '@tboat/protocol'
import type { WorkflowSuggestionDecision } from '../../shared/types'
import { getWorkflowSuggestionTargets, type WorkflowSuggestion } from '../../shared/workflow-suggestions'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'
import { StudioSelect } from './StudioControls'

type Props = {
  requirement: Requirement
  sessionId: string
  userId: string
  busy: boolean
  onApplied?: (next: Requirement, continuedToStageId?: string) => void
  onOpenTarget?: (stageId: string, text: string) => Promise<void>
}

const primary = 'studio-press studio-primary inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-caption font-medium disabled:opacity-45'
const secondary = 'studio-press inline-flex h-8 items-center justify-center gap-1 rounded-lg px-2.5 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45'

export function WorkflowSuggestions(props: Props): React.JSX.Element | null {
  const { requirement, userId, sessionId } = props
  const [cards, setCards] = useState<WorkflowSuggestion[]>([])
  const [receipt, setReceipt] = useState('')
  useEffect(() => {
    const api = window.tboat?.requirements
    if (!api?.listSuggestions) return
    let version = 0
    const refresh = async () => {
      const current = ++version
      try {
        const list = await api.listSuggestions(requirement.id)
        if (current === version) setCards(list.filter(c =>
          c.sessionId === sessionId && c.userId === userId && c.teamId === requirement.teamId
        ))
      } catch (err) {
        if (current === version) setReceipt(String(err))
      }
    }
    const off = api.onSuggestionsUpdated(refresh)
    void refresh()
    return () => { version++; off() }
  }, [requirement.id, requirement.teamId, sessionId, userId])

  if (!cards.length && !receipt) return null
  return (
    <div className="space-y-2">
      {receipt && (
        <div role="status" className="flex items-center gap-2 text-caption text-[var(--ink-secondary)]">
          {receipt}
          <button type="button" onClick={() => setReceipt('')} className={secondary} aria-label="×"><X className="size-3.5" /></button>
        </div>
      )}
      {cards.map(card => (
        <SuggestionCard key={card.id + ':' + card.revision} {...props} card={card} setReceipt={setReceipt} />
      ))}
    </div>
  )
}

function SuggestionCard({
  card, requirement, userId, busy, onApplied, onOpenTarget, setReceipt
}: Props & { card: WorkflowSuggestion; setReceipt: (message: string) => void }): React.JSX.Element {
  const { locale } = useI18n()
  const tr = (zh: string, en: string) => locale.startsWith('zh') ? zh : en
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [reviewedAt, setReviewedAt] = useState('')
  const [draft, setDraft] = useState(() => card.items.map(i => ({ ...i, selected: i.verified })))
  const { kind, sourceStageId } = card
  const heading = card.partial ? tr('还剩 ' + card.items.length + ' 项待处理', card.items.length + ' remaining') : card.title
  const reason = card.partial ? card.items.map(item => item.title).join(' / ') : card.reason
  const continuing = kind === 'continue'
  const completing = continuing || kind === 'handoff'
  const title = {
    contract_change: tr('接口变更', 'API change'),
    task_dispatch: tr('任务分发', 'Assign tasks'),
    rework: tr('缺陷修复', 'Request fixes'),
    handoff: card.replyToHandoffIds.length ? tr('交回复验', 'Return for review') : tr('阶段交接', 'Handoff'),
    continue: tr('完成并继续', 'Complete and continue')
  }[kind]
  const source = requirement.stages.find(s => s.id === sourceStageId)
  const targets = getWorkflowSuggestionTargets(requirement, sourceStageId, kind, userId)
  const stageLabel = (stage: RequirementStage) => {
    const ids = getStageAssigneeIds(stage)
    const names = ids.filter(id => id !== userId).map(id =>
      stage.assignees?.find(a => a.userId === id)?.displayName ||
      (stage.assigneeUserId === id && stage.assigneeDisplayName) || id
    )
    return stage.name + ' · ' + (names.join('、') || (ids.length ? tr('我', 'Me') : tr('待认领', 'Unassigned')))
  }
  const rows = draft.map(item => {
    const target = targets.find(s => s.id === item.targetStageId)
    const owners = getStageAssigneeIds(target)
    return { ...item, target, assigneeUserIds: owners, personal: owners.length === 1 && owners[0] === userId }
  })
  const verified = rows.filter(i => i.verified).length
  const unknown = rows.filter(i => !i.assigneeUserIds.length).length
  const ready = rows.filter(i => i.assigneeUserIds.length && i.verified && i.markdownContent.trim() && (completing || i.selected))
  const remote = ready.filter(i => completing || !i.personal)
  const local = [...new Set(ready.filter(i => !completing && i.personal).map(i => i.target!))]
  const blocked = busy || saving || !!requirement.canceledAt || !!requirement.archivedAt ||
    !source || !getStageAssigneeIds(source).includes(userId) || source.status !== card.sourceStageStatus ||
    (completing && source.status !== 'active')
  const stale = reviewedAt !== requirement.updatedAt
  const patch = (index: number, change: Partial<typeof draft[number]>) =>
    setDraft(list => list.map((item, pos) => pos === index ? { ...item, ...change } : item))
  const handle = async (action: WorkflowSuggestionDecision['action'], selected = remote) => {
    if (saving) return
    setSaving(true)
    setError('')
    const identity = { id: card.id, revision: card.revision }
    try {
      const result = await window.tboat.requirements.decideSuggestion(action === 'dismiss'
        ? { ...identity, action }
        : {
            ...identity, action, expectedRequirementUpdatedAt: reviewedAt,
            items: selected.map(({ id, targetStageId, assigneeUserIds, markdownContent, verified }) =>
              ({ id, targetStageId, assigneeUserIds, markdownContent, verified }))
          })
      if (result.requirement) onApplied?.(result.requirement, result.continuedToStageId)
      if (!result.ok) {
        setError(result.error || tr('请重新核对这条建议', 'Review this suggestion again.'))
        return
      }
      if (result.localTask) await onOpenTarget?.(result.localTask.stageId, result.localTask.text)
      if (action === 'send') setReceipt(result.error || (completing
        ? tr('已完成「' + source?.name + '」', 'Completed ' + source?.name)
        : tr('已向需求群发送 ' + selected.length + ' 项，已通知相关负责人', 'Shared ' + selected.length + ' items with the requirement group.')))
      setOpen(false)
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }
  const names = [...new Set(rows.flatMap(row => row.target ? [stageLabel(row.target)] : []))]
  const Icon = kind === 'contract_change' ? GitPullRequest : ListChecks
  const sendLabel = continuing ? tr('完成并继续', 'Complete and continue')
    : completing ? tr('完成并交接', 'Complete and hand off')
      : kind === 'rework' ? tr('派修 ' + remote.length + ' 项', 'Request ' + remote.length + ' fixes')
        : tr('发送 ' + remote.length + ' 项', 'Send ' + remote.length + ' items')

  return (
    <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4 text-[var(--ink-primary)]">
      <div className="flex items-center gap-2 text-caption font-medium text-[var(--accent-ink)]">
        <Icon className="size-4" />{title}
        <span className="font-normal text-[var(--ink-muted)]">{tr('仅自己可见', 'Private suggestion')}</span>
      </div>
      <h3 className="mt-2 text-body-sm font-semibold break-words">{heading}</h3>
      <p className="mt-1 line-clamp-2 text-caption leading-relaxed text-[var(--ink-secondary)]">{reason}</p>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-52 text-caption text-[var(--ink-secondary)]">
          <div className="truncate" title={names.join(' / ')}>{names.join(' / ')}</div>
          <div className="mt-0.5 text-[var(--ink-muted)]">
            {verified + tr(' 项已核实', ' verified')}
            {verified < rows.length && ' · ' + (rows.length - verified) + tr(' 项待复核', ' to review')}
            {!!unknown && ' · ' + unknown + tr(' 项待分配', ' unassigned')}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className={secondary} disabled={saving || busy} onClick={() => void handle('dismiss')}>{tr('忽略', 'Dismiss')}</button>
          <button type="button" className={primary} disabled={saving} onClick={() => {
            setReviewedAt(requirement.updatedAt)
            setOpen(true)
          }}>{tr('查看并调整', 'Review')}<ArrowRight className="size-3.5" /></button>
        </div>
      </div>
      {!open && error && <p role="alert" className="mt-2 text-caption text-red-500">{error}</p>}
      <MotionModal open={open} onClose={saving ? undefined : () => setOpen(false)}
        panelClassName="flex max-h-[86vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--ink-primary)] shadow-xl">
        <header className="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3">
          <div>
            <div className="text-caption text-[var(--ink-muted)]">{requirement.code} · {source?.name} · {title}</div>
            <h2 className="mt-1 text-body-sm font-semibold break-words">{heading}</h2>
          </div>
          <button type="button" className={secondary} disabled={saving} aria-label={tr('关闭', 'Close')} onClick={() => setOpen(false)}><X className="size-4" /></button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 text-caption">
          {!card.partial && <p className="pt-4 leading-relaxed text-[var(--ink-secondary)]">{reason}</p>}
          {card.requirementUpdatedAt !== requirement.updatedAt && (
            <p className="mt-2 font-medium text-amber-600">{tr('需求已有更新，下方显示当前负责人，请重新核对。', 'Requirement updated. Check current assignees below.')}</p>
          )}
          {!!card.replyToHandoffIds.length && (
            <div className="mt-2 text-[var(--ink-secondary)]">
              {tr('将回复以下事项', 'Replying to')}
              {card.replyToHandoffIds.map(id => <p className="mt-1 line-clamp-2" key={id}>
                {requirement.latestHandoffs.find(h => h.id === id)?.markdownContent ?? tr('事项已变化', 'Request changed')}
              </p>)}
            </div>
          )}
          <div className="divide-y divide-[var(--border-hairline)]">
            {rows.map((item, index) => (
              <div key={item.id} className="space-y-2.5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex min-w-0 items-start gap-2 text-body-sm font-medium">
                    {!completing && <input type="checkbox" className="mt-1" checked={item.selected} disabled={!item.verified || saving}
                      onChange={e => patch(index, { selected: e.target.checked })} />}
                    {item.title}
                  </label>
                  {card.items[index].verified
                    ? <span className="flex items-center gap-1 text-[var(--accent-ink)]"><Check className="size-3" />{tr('已核实', 'Verified')}</span>
                    : <label className="flex items-center gap-1.5 text-amber-600">
                        <input type="checkbox" checked={item.verified} disabled={saving}
                          onChange={e => patch(index, { verified: e.target.checked, selected: e.target.checked })} />
                        {tr('我已复核', 'I verified this')}
                      </label>}
                </div>
                <p className="whitespace-pre-wrap break-words border-l-2 border-[var(--border-strong)] pl-2.5 leading-relaxed text-[var(--ink-secondary)]">{item.evidence}</p>
                {continuing ? (
                  <div>{item.target ? stageLabel(item.target) : tr('当前已无法接续该阶段', 'Stage no longer available')}</div>
                ) : (
                  <>
                    <StudioSelect
                      ariaLabel={tr('接收阶段和负责人', 'Target stage and assignees')}
                      className="w-full"
                      disabled={saving}
                      value={item.target?.id ?? ''}
                      options={[
                        { value: '', label: tr('选择负责阶段', 'Choose a stage') },
                        ...targets.map(stage => ({
                          value: stage.id,
                          label: stageLabel(stage),
                          disabled: !getStageAssigneeIds(stage).length
                        }))
                      ]}
                      onChange={value => patch(index, { targetStageId: value || null })}
                    />
                    <textarea aria-label={tr('事项正文', 'Item content')} rows={4} value={item.markdownContent} disabled={saving}
                      className="block w-full resize-y rounded-lg border border-[var(--border-control)] bg-[var(--bg-canvas)] px-3 py-2 leading-relaxed focus:border-[var(--border-strong)] focus:outline-none"
                      onChange={e => patch(index, { markdownContent: e.target.value })} />
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
        <footer className="space-y-2.5 border-t border-[var(--border-hairline)] px-5 py-3 text-caption text-[var(--ink-secondary)]">
          {continuing ? (
            <p>{tr('只更新阶段进度，保留工作笔记，不给自己发通知。', 'Update progress and keep notes private. No self-notification.')}</p>
          ) : (
            <>
              {!!remote.length && <p>{completing
                ? tr('将完成当前阶段，所有接收阶段共享同一份交接内容，需求群可见。', 'Complete this stage and share a single handoff with all selected stages in the group.')
                : tr('正文按负责阶段合并，发至需求群并通知其他负责人。未选、待复核和未分配项会保留。', 'Group items by stage, post to the requirement group and notify other owners. Unsent items stay here.')}</p>}
              {!!remote.length && source?.status === 'pending' && <p>{tr('发送后会开始当前阶段。', 'Sending will start the current stage.')}</p>}
              {!!local.length && <p>{tr('本人负责的事项只打开本地草稿，不发送、不切换阶段状态。', 'Your own items open as private drafts without changing stage status.')}</p>}
              {!remote.length && !local.length && <p>{tr('请先复核事项、选择负责人并填写正文。', 'Verify items, select owners and fill in the content.')}</p>}
            </>
          )}
          {error && <p role="alert" className="text-red-500">{error}</p>}
          {blocked && !saving && <p>{busy ? tr('本轮工作结束后可确认', 'Available when this turn ends.') : tr('阶段已变化，请根据最新进度重新生成建议。', 'Stage changed. Regenerate the suggestion.')}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button type="button" className={secondary} disabled={saving} onClick={() => setOpen(false)}>{tr('稍后处理', 'Later')}</button>
            {stale ? (
              <button type="button" className={primary} disabled={saving} onClick={() => { setReviewedAt(requirement.updatedAt); setError('') }}>
                {tr('已核对最新需求', 'Reviewed latest changes')}
              </button>
            ) : (
              <>
                {local.map(stage => <button key={stage.id} type="button" className={remote.length ? secondary : primary}
                  disabled={blocked || !onOpenTarget} onClick={() => void handle('prepare', ready.filter(i => i.target === stage))}>
                  {tr('继续处理', 'Open')} · {stage.name}<ArrowUpRight className="size-3.5" />
                </button>)}
                {(completing || remote.length > 0) && <button type="button" className={primary} disabled={blocked || (completing && remote.length !== rows.length)}
                  onClick={() => void handle('send')}>
                  {continuing ? <ArrowRight className="size-3.5" /> : <Send className="size-3.5" />}{sendLabel}
                </button>}
              </>
            )}
          </div>
        </footer>
      </MotionModal>
    </section>
  )
}
