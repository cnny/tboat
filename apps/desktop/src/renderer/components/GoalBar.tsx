import { useState } from 'react'
import { Pause, Play, RefreshCw, Target, X } from 'lucide-react'
import type { GoalAction, LocalSession, SendMessageInput } from '../../shared/types'
import { useI18n } from '../i18n'
import { useConfirm } from './ConfirmDialog'

export function GoalBar({ session, send }: {
  session: LocalSession
  send: (input: SendMessageInput) => Promise<boolean | void>
}) {
  const zh = useI18n().locale.startsWith('zh')
  const confirm = useConfirm()
  const [busy, setBusy] = useState(false)
  const goal = session.agentType === 'codex' ? session.goal : null
  const running = session.status === 'running' || session.status === 'waiting_approval'
  const last = session.messages.slice().reverse().find(m => m.role === 'user')
  const agyGoal = session.agentType === 'antigravity' && last?.nativeCommand?.name === 'goal' && running
  if (!goal && !session.interrupted && !agyGoal) return null
  const status = goal && (zh ? {
    active: '推进中', complete: '已完成', paused: '已暂停', blocked: '需处理',
    usageLimited: '额度不足', budgetLimited: '达到预算'
  } : {
    active: 'Active', complete: 'Complete', paused: 'Paused', blocked: 'Blocked',
    usageLimited: 'Usage limit', budgetLimited: 'Budget limit'
  })[goal.status]
  const text = goal?.objective || last?.text || session.title
  const act = async (action: GoalAction | 'continue') => {
    if (action === 'clear' && goal?.status !== 'complete') {
      const confirmed = await confirm({
        title: zh ? '清除目标' : 'Clear goal',
        details: text,
        description: zh ? '对话和代码会保留。' : 'Your messages and files will be kept.',
        confirmLabel: zh ? '清除' : 'Clear',
        danger: true
      })
      if (!confirmed) return
    }
    setBusy(true)
    try {
      if (action === 'continue') {
        await send({text: zh ? '请先检查上次中断时的实际进度，再根据原要求继续未完成的部分。' :
          'Check the actual state after the interruption, then continue the unfinished work under the original requirements.'})
      } else if (action === 'resume') {
        await send({ goalAction: action, nativeCommand: { name: 'goal', agentType: 'codex', kind: 'rpc' },
          text: zh ? '继续当前目标' : 'Resume current goal' })
      } else {
        await send({ text: '', goalAction: action })
      }
    } finally {
      setBusy(false)
    }
  }
  const badge = session.interrupted ? (zh ? '上次执行中断' : 'Interrupted') :
    agyGoal ? (zh ? '目标请求执行中' : 'Goal request running') :
    goal?.status === 'active' && !running ? (zh ? '目标待继续' : 'Ready to resume') : status
  const control = 'studio-press inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 hover:bg-[var(--bg-hover)] disabled:opacity-40'
  return (
    <section className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-4 py-2 text-caption">
      <div className="mx-auto flex max-w-[920px] items-center gap-2">
        <Target size={15} className="shrink-0 text-[var(--accent)]" />
        <span className="shrink-0 font-medium">{badge}</span>
        <span className="min-w-0 flex-1 truncate text-[var(--ink-secondary)]" title={text}>{text}</span>
        {goal && typeof goal.tokensUsed === 'number' && <span className="hidden shrink-0 text-micro tabular-nums text-[var(--ink-muted)] lg:inline">
          {goal.tokensUsed.toLocaleString()}{goal.tokenBudget != null ? ' / ' + goal.tokenBudget.toLocaleString() : ''} tokens
          {goal.timeUsedSeconds != null && ' · ' + goal.timeUsedSeconds + 's'}
        </span>}
        {goal?.status === 'active' && running && <button className={control} disabled={busy}
          title={zh ? '暂停目标，当前步骤可能仍在收尾' : 'Pause the goal after the current step'}
          onClick={() => void act('pause')}><Pause size={13}/>{zh ? '暂停' : 'Pause'}</button>}
        {!running && (session.interrupted || (goal && goal.status !== 'complete')) &&
          <button className={control} disabled={busy} onClick={() => void act(goal && goal.status !== 'complete' ? 'resume' : 'continue')}>
            <Play size={13}/>{zh ? '继续' : 'Resume'}</button>}
        {goal && <>
          <button className={control} disabled={busy} title={zh ? '刷新目标状态' : 'Refresh goal'}
            onClick={() => void act('refresh')}><RefreshCw size={13}/></button>
          {!running && <button className={control} disabled={busy} title={zh ? '清除目标' : 'Clear goal'}
            onClick={() => void act('clear')}><X size={14}/></button>}
        </>}
      </div>
    </section>
  )
}
