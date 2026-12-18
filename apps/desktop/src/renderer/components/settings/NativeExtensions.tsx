import React, { useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import type { AgentKind } from '../../../shared/types'
import type { ExtensionKind, ExtensionList, ExtensionRequest } from '../../../shared/native-extensions'
import { useI18n } from '../../i18n'
import { useConfirm } from '../ConfirmDialog'
import { StudioGroupCard, StudioSegmented, StudioSwitch } from '../StudioControls'

const field = 'studio-control min-w-0 rounded-lg px-2.5 py-1.5 text-caption text-[var(--ink-primary)] focus:outline-none'
const button = 'studio-action'

export function NativeExtensions({ onChanged }: { onChanged: () => Promise<void> }) {
  const { locale, t } = useI18n()
  const confirm = useConfirm()
  const zh = locale.startsWith('zh')
  const [agent, setAgent] = useState<AgentKind>('codex')
  const [kind, setKind] = useState<ExtensionKind>('mcp')
  const [config, setConfig] = useState<ExtensionList>()
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [target, setTarget] = useState('')
  const [args, setArgs] = useState('')
  const [transport, setTransport] = useState<'http' | 'stdio'>('http')
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const attempt = useRef(0)
  const mcp = kind === 'mcp'

  function reset() {
    setAdding(false)
    setName('')
    setTarget('')
    setArgs('')
  }
  async function invoke(input: ExtensionRequest) {
    const id = ++attempt.current
    setBusy(true)
    setError('')
    setResult('')
    try {
      const next = await window.tboat.agent.extensions(input)
      if (attempt.current !== id) return
      setConfig(next)
      if (input.action !== 'list') {
        reset()
        setResult(zh ? '已更新当前空间和账号的配置。新会话将使用此配置。' :
          'Updated the current space and account. New sessions will use these settings.')
        void onChanged()
      }
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
              .replace(/^Error invoking remote method '[^']+':\s*/i, '')
              .replace(/^Error:\s*/i, '')
              .trim()
          : String(e)
      )
    } finally {
      if (attempt.current === id) setBusy(false)
    }
  }
  function load(nextAgent: AgentKind, nextKind: ExtensionKind) {
    reset()
    setConfig(undefined)
    setAgent(nextAgent)
    setKind(nextKind)
    void invoke({ action: 'list', agent: nextAgent, kind: nextKind })
  }

  const pluginHint = agent === 'codex' ? 'plugin@marketplace' : (zh ? '插件名或 plugin@marketplace' : 'Name or plugin@marketplace')
  const addLabel = mcp ? (zh ? '添加服务' : 'Add server') : (zh ? '安装插件' : 'Install plugin')
  return (
    <StudioGroupCard className="mt-3">
      <button type="button" className="flex w-full items-center justify-between gap-2 px-4 py-3.5 text-left"
        aria-expanded={opened} onClick={() => {
          setOpened(!opened)
          if (!opened && !busy) load(agent, kind)
        }}>
        <span className="text-body-sm font-medium text-[var(--ink-primary)]">
          {zh ? '管理 MCP 服务和插件' : 'Manage MCP servers and plugins'}
        </span>
        {opened ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
      </button>
      {opened && <>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <StudioSegmented<AgentKind> value={agent} disabled={busy} onChange={next => load(next, kind)}
            options={[{ value: 'codex', label: 'Codex' }, { value: 'antigravity', label: 'Antigravity' }]} />
          <StudioSegmented<ExtensionKind> value={kind} disabled={busy} onChange={next => load(agent, next)}
            options={[{ value: 'mcp', label: 'MCP' }, { value: 'plugin', label: zh ? '插件' : 'Plugins' }]} />
          <button type="button" className={button + ' ml-auto'} disabled={busy} title={zh ? '刷新' : 'Refresh'} onClick={() => load(agent, kind)}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          </button>
          <button type="button" className={adding ? button : 'studio-action studio-action-accent'} disabled={busy || !config} onClick={() => adding ? reset() : setAdding(true)}>
            {adding ? <X className="size-3" /> : <Plus className="size-3" />}{adding ? (zh ? '取消' : 'Cancel') : addLabel}
          </button>
        </div>
        {adding && config && <form className="flex flex-col gap-2 px-4 py-3" onSubmit={async e => {
          e.preventDefault()
          if (busy || !name.trim() || mcp && !target.trim()) return
          const details = [agent, name.trim(), mcp ? target.trim() : '', mcp && transport === 'stdio' ? args : ''].filter(Boolean)
          const confirmed = await confirm({
            title: addLabel,
            details: details.join('\n'),
            description: zh ? '仅在信任此来源时继续。' : 'Only continue if you trust this source.',
            confirmLabel: zh ? (mcp ? '添加' : '安装') : (mcp ? 'Add' : 'Install')
          })
          if (!confirmed) return
          void invoke({ action: 'add', agent, kind, name: name.trim(), scope: config.scope,
            transport, target: target.trim(), args: args.split('\n').filter(Boolean) })
        }}>
          <div className="flex flex-wrap items-center gap-2">
            <input required disabled={busy} autoFocus className={field + ' flex-1'} value={name} onChange={e => setName(e.target.value)}
              placeholder={mcp ? (zh ? '服务名称' : 'Server name') : pluginHint} />
            {mcp && <StudioSegmented<'http' | 'stdio'> value={transport} disabled={busy}
              onChange={next => { setTransport(next); setArgs(''); setTarget('') }}
              options={[{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'stdio' }]} />}
          </div>
          {mcp && <input required disabled={busy} className={field} value={target} onChange={e => setTarget(e.target.value)}
            type={transport === 'http' ? 'url' : 'text'} placeholder={transport === 'http' ? 'https://example.com/mcp' : (zh ? '可执行文件路径或命令名' : 'Executable path or command name')} />}
          {mcp && transport === 'stdio' && <textarea disabled={busy} className={field} rows={3} value={args}
            placeholder={zh ? '每行一个参数' : 'One argument per line'} onChange={e => setArgs(e.target.value)} />}
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption text-[var(--ink-muted)]">
              {zh ? '仅限当前空间和账号。请勿在参数或网址中填写密钥。' : 'Current space and account only. Keep secrets out of URLs and arguments.'}
            </span>
            <button type="submit" className="studio-primary shrink-0 rounded-lg px-3 py-1.5 text-caption disabled:opacity-50"
              disabled={busy || !name.trim() || mcp && !target.trim()}>{addLabel}</button>
          </div>
        </form>}
        {(!!error || !!result) && <p role="status" className={'px-4 py-2 text-caption ' + (error ? 'text-rose-600' : 'text-[var(--ink-secondary)]')}>{error || result}</p>}
        {config && config.items.length === 0 && !adding && <div className="px-4 py-3 text-caption text-[var(--ink-muted)]">
          {zh ? '当前空间和账号暂无配置。' : 'Nothing configured in this space for this account.'}
        </div>}
        {config?.items.map(item => {
          const change = (action: 'login' | 'logout' | 'enable' | 'disable' | 'remove') =>
            void invoke({ action, agent, kind, name: item.name, scope: config.scope })
          const signedIn = item.auth === 'oauth'
          return <div key={item.name} className="flex items-center gap-3 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-caption font-medium text-[var(--ink-primary)]" title={item.name}>{item.name}</p>
              <p className="text-micro text-[var(--ink-muted)]">
                {[item.transport, item.enabled ? (zh ? '已启用' : 'Enabled') : (zh ? '已停用' : 'Disabled'), item.auth && item.auth !== 'unsupported' ? item.auth : ''].filter(Boolean).join(' · ')}
              </p>
            </div>
            {mcp && agent === 'codex' && item.transport === 'http' && item.enabled && <button type="button" disabled={busy}
              className={button} onClick={async () => {
                if (!signedIn) return change('login')
                const confirmed = await confirm({
                  title: zh ? '注销 MCP 服务' : 'Sign out of MCP server',
                  details: item.name,
                  confirmLabel: zh ? '注销' : 'Sign out'
                })
                if (confirmed) change('logout')
              }}>{signedIn ? (zh ? '注销' : 'Sign out') : (zh ? '授权' : 'Authorize')}</button>}
            <StudioSwitch checked={item.enabled} disabled={busy} ariaLabel={item.name} onChange={enabled => change(enabled ? 'enable' : 'disable')} />
            <button type="button" className="studio-action studio-action-icon hover:text-rose-600 dark:hover:text-rose-400" disabled={busy} title={t('common.remove')} onClick={async () => {
              const confirmed = await confirm({
                title: zh ? '移除配置' : 'Remove configuration',
                details: agent + ' · ' + item.name,
                description: zh ? '仅从当前空间的账号中移除此配置。' : 'This removes the entry for this space and account only.',
                confirmLabel: t('common.remove'),
                danger: true
              })
              if (confirmed) change('remove')
            }}><Trash2 className="size-3.5" /></button>
          </div>
        })}
      </>}
    </StudioGroupCard>
  )
}
