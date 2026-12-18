import { useState } from 'react'
import { agentName, isCustomAgentKind, type CustomAgentKind } from '@tboat/protocol'
import type { CustomAcpAgents } from '../../../shared/types'
import { useI18n } from '../../i18n'

// Every line is one argv entry, including paths with spaces. No shell expansion.
function argsFromLines(value: string): string[] {
  return value.split(/\r?\n/).filter(arg => arg.trim().length > 0)
}

export function CustomAcpForm({ agents, editing, onSave, onClose }: {
  agents: CustomAcpAgents
  editing?: CustomAgentKind
  onSave: (agents: CustomAcpAgents, selected?: CustomAgentKind) => Promise<void>
  onClose: () => void
}) {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const config = editing && agents[editing]
  const [name, setName] = useState(editing ? agentName(editing) : '')
  const [command, setCommand] = useState(config?.command ?? '')
  const [args, setArgs] = useState(config?.args.join('\n') ?? '')
  const [check, setCheck] = useState(config?.authCheckArgs?.join('\n') ?? '')
  const [busy, setBusy] = useState(false)
  const [remove, setRemove] = useState(false)
  const [error, setError] = useState('')
  const field = 'mt-1.5 w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-recessed)] px-3 py-2 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none'

  const save = async (deleting = false) => {
    const id = editing ?? `acp-${name.trim()}`
    if (!isCustomAgentKind(id)) {
      setError(zh ? '名称以字母、汉字或数字开头，可包含点、短横线和下划线，最多 40 个字符。' : 'Use up to 40 letters, numbers, dots, hyphens or underscores. Start with a letter or number.')
      return
    }
    if (!editing && agents[id]) {
      setError(zh ? '这个名称已被使用。' : 'This name is already in use.')
      return
    }
    const next = { ...agents }
    if (deleting) delete next[id]
    else {
      const authCheckArgs = argsFromLines(check)
      next[id] = { command: command.trim(), args: argsFromLines(args), ...(authCheckArgs.length ? { authCheckArgs } : {}) }
    }
    setBusy(true)
    try {
      await onSave(next, deleting ? undefined : id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="space-y-4 text-caption text-[var(--ink-secondary)]" onSubmit={event => {
      event.preventDefault()
      if (!busy && !remove) void save()
    }}>
      <div>
        <h2 className="text-lg font-semibold text-[var(--ink-primary)]">{editing ? agentName(editing) : zh ? '自定义 ACP 代理' : 'Custom ACP agent'}</h2>
        <p className="mt-1">{zh ? '保存后会在本机运行此程序。请使用可信的 ACP 程序，在终端完成账号登录。' : 'Saving runs this program locally. Use a trusted ACP agent and sign in from your terminal.'}</p>
      </div>
      <div className="flex flex-wrap gap-3">
        {!editing && <label className="min-w-36 flex-1">{zh ? '代理名称' : 'Agent name'}
          <input required autoFocus className={field} maxLength={40} placeholder="MyAgent" value={name} onChange={e => setName(e.target.value)} />
        </label>}
        <label className="min-w-60 flex-[2]">{zh ? '可执行文件或命令名' : 'Executable path or command'}
          <input required className={`${field} font-mono`} spellCheck={false} placeholder="~/.local/bin/my-agent" value={command} onChange={e => setCommand(e.target.value)} />
        </label>
      </div>
      <label className="block">{zh ? '启动参数 · 每行一个，无需引号' : 'Launch arguments · one per line, no quotes'}
        <textarea className={`${field} resize-y font-mono`} rows={2} spellCheck={false} placeholder={'acp\n--stdio'} value={args} onChange={e => setArgs(e.target.value)} />
      </label>
      <details open={Boolean(config?.authCheckArgs)}>
        <summary className="cursor-pointer font-medium">{zh ? '登录检查参数（可选）' : 'Sign-in check arguments (optional)'}</summary>
        <label className="mt-2 block leading-relaxed">
          {zh ? '仅用于不支持 auth/status 的代理。每行一个参数，程序须在已登录时返回 0。无法确认登录时，代理不会出现在聊天输入框中。' : 'For agents without auth/status, enter one argument per line. The program must exit with 0 only when signed in. Unverified agents stay out of the chat picker.'}
          <textarea className={`${field} resize-y font-mono`} rows={2} spellCheck={false} placeholder={'auth\nstatus'} value={check} onChange={e => setCheck(e.target.value)} />
        </label>
      </details>
      {error && <p role="alert" className="text-rose-600">{error}</p>}
      <div className="flex items-center gap-2">
        {editing && <button type="button" disabled={busy} className="studio-action text-rose-600" onClick={() => remove ? void save(true) : setRemove(true)}>
          {remove ? (zh ? '确认移除代理' : 'Confirm removal') : t('common.remove')}
        </button>}
        <div className="flex-1" />
        <button type="button" className="studio-action" disabled={busy} onClick={() => remove ? setRemove(false) : onClose()}>{t('common.cancel')}</button>
        {!remove && <button type="submit" className="studio-action studio-action-accent" disabled={busy || !name.trim() || !command.trim()}>
          {busy ? t('settings.providers.detecting') : t('common.save')}
        </button>}
      </div>
    </form>
  )
}
