import React from 'react'
import { AlertTriangle, Plus, X } from 'lucide-react'
import type { TboatMemoryItem, TboatMemoryRevision } from '../../shared/types'
import { useI18n } from '../i18n'
import { formatDateTime } from '../lib/utils'
import { StudioCombobox, StudioSelect } from './StudioControls'

type FactKind = NonNullable<TboatMemoryItem['factKind']>

export function factLabel(kind: FactKind, zh: boolean): string {
  return {
    rule: zh ? '制度与规则' : 'Rule',
    implementation: zh ? '实际实现' : 'Implementation',
    observation: zh ? '观察结果' : 'Observation',
    experience: zh ? '实践经验' : 'Experience'
  }[kind]
}

export function MemoryContext({ item }: { item: TboatMemoryItem | TboatMemoryRevision }) {
  const { locale } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const { conditions, validFrom, validUntil, aliases } = item
  const superseded = item.status === 'superseded'
  if (!(conditions?.length || validFrom || validUntil || aliases?.length || superseded)) return null
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-caption text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
      {superseded && (
        <>
          <dt className="text-[var(--ink-muted)]">{zh ? '版本状态' : 'Version'}</dt>
          <dd className="font-medium text-[var(--accent-ink)]">
            {validUntil && new Date(validUntil).getTime() > Date.now()
              ? (zh ? '只读，生效期结束后将由新版替代' : 'Read-only · Replacement scheduled')
              : (zh ? '已被替代，只读' : 'Superseded · Read-only')}
          </dd>
        </>
      )}
      {!!conditions?.length && (
        <>
          <dt className="text-[var(--ink-muted)]">{zh ? '适用条件' : 'Applies to'}</dt>
          <dd>{conditions.map(({ key, value }) => key === 'tboat.gitRevision'
            ? (zh ? '仅适用于已核验的仓库与提交' : 'Only for the verified repository and commit')
            : `${key} · ${value}`).join('　/　')}</dd>
        </>
      )}
      {(validFrom || validUntil) && (
        <>
          <dt className="text-[var(--ink-muted)]">{zh ? '生效区间' : 'Effective period'}</dt>
          <dd className="flex flex-wrap gap-x-3">
            {validFrom && (
              <span>
                {zh ? '自 ' : 'From '}
                {formatDateTime(validFrom)}
              </span>
            )}
            {validUntil && (
              <span>
                {zh ? '至 ' : 'Until '}
                {formatDateTime(validUntil)}
                {zh ? ' 前' : ' (exclusive)'}
              </span>
            )}
          </dd>
        </>
      )}
      {!!aliases?.length && (
        <>
          <dt className="text-[var(--ink-muted)]">{zh ? '领域与标签别名' : 'Domain & tag aliases'}</dt>
          <dd>{aliases.map(({ tag, alias }) => `${tag} · ${alias}`).join('　/　')}</dd>
        </>
      )}
    </dl>
  )
}

const sourceNames: Record<string, string> = {
  memory: '共享结论',
  handoff: '阶段交接',
  requirement: '需求文档',
  message: '群聊消息',
  session: '会话',
  commit: '代码提交',
  document: '文档',
  manual: '人工记录',
  mcp_hot: 'MCP 沉淀',
  task_done: '任务完成',
  compact_hook: '会话压缩',
  requirement_handoff: '需求交接'
}

export const revisionNames: Record<string, string> = {
  created: '创建',
  updated: '更新',
  merged: '合并',
  corroborated: '印证',
  promoted: '晋升',
  marked_stale: '标记过时',
  superseded: '被替代',
  archived: '归档',
  restored: '恢复生效',
  rolled_back: '回滚',
  conflicted: '发现冲突',
  flagged_conflict: '标记冲突',
  resolved_conflict: '解决冲突',
  locked: '锁定官方制度',
  unlocked: '解除锁定',
  classified: '整理标签',
  withdrawn: '撤回出处'
}

export function MemoryEvidence({ memory }: { memory: TboatMemoryItem }) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const sources = memory.evidence ?? []
  function sourceLabel(kind: string) {
    if (kind === 'agent_learning') return t('memories.evidence.agentLearning')
    if (kind === 'native_watcher') return t('memories.sourceType.native_watcher')
    if (zh) return sourceNames[kind] ?? kind
    return kind === 'memory' ? 'Shared conclusion' : kind
  }
  return (
    <div className="space-y-2">
      {sources.length === 0 && (
        <p className="text-caption text-[var(--ink-muted)]">
          {zh ? '暂无可查看的出处' : 'No accessible sources'}
        </p>
      )}
      {sources.map((source) => {
        const disputed = source.relation === 'conflict' && !source.withdrawnAt && !source.retiredAt
        // A shared summary points to an opaque withdrawal receipt, not the
        // original document. Keep the revision and locator, never the receipt.
        const reference = source.kind === 'memory' || /^[0-9a-f]{64}$/i.test(source.sourceId)
          ? null : source.sourceId
        const version = source.version && source.version !== reference && !/^[0-9a-f]{64}$/i.test(source.version)
          ? source.version : null
        return (
          <div
            key={source.id}
            className={`space-y-1 border-l-2 pl-3 [overflow-wrap:anywhere] ${
              disputed ? 'border-amber-500' : 'border-[var(--border-strong)]'
            }`}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-[var(--ink-secondary)]">
              {source.withdrawnAt ? (
                <span>
                  {zh ? '已撤回' : 'Withdrawn'} · {formatDateTime(source.withdrawnAt)}
                </span>
              ) : source.retiredAt ? (
                <span>
                  {zh ? '历史依据，已失效' : 'Retired source'} · {formatDateTime(source.retiredAt)}
                </span>
              ) : (
                disputed && (
                  <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="size-3" />
                    {zh ? '冲突依据' : 'Conflicting source'}
                  </span>
                )
              )}
              <span>{sourceLabel(source.kind)}</span>
              <span>
                {zh ? '关联版本' : 'Memory'} v{source.memoryVersion}
              </span>
              {!source.withdrawnAt && !source.retiredAt && (
                <span>
                  {source.verified
                    ? zh
                      ? '已核对原文'
                      : 'Quote checked'
                    : zh
                    ? '原文待核实'
                    : 'Unverified source'}
                </span>
              )}
              {source.locator && <span>{source.locator}</span>}
            </div>
            {source.quote && <blockquote
              className={`whitespace-pre-wrap text-body-sm ${
                source.withdrawnAt
                  ? 'text-[var(--ink-muted)] line-through'
                  : source.retiredAt
                  ? 'text-[var(--ink-muted)]'
                  : 'text-[var(--ink-primary)]'
              }`}
            >
              {source.quote}
            </blockquote>}
            {(reference || version) && (
              <p className="select-text text-micro text-[var(--ink-muted)]">
                {reference && <span className="font-mono">{reference}</span>}
                {reference && version && ' · '}
                {version && <span>{zh ? '出处版本' : 'Source version'} {version}</span>}
              </p>
            )}
          </div>
        )
      })}
    </div>
  )
}

function localDateTime(iso?: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, -1)
}

export function knowledgeDraft(memory?: TboatMemoryItem) {
  return {
    domains: memory?.domains?.join(', ') ?? '',
    factKind: memory?.factKind,
    validFrom: localDateTime(memory?.validFrom),
    validUntil: localDateTime(memory?.validUntil),
    aliases: memory?.aliases ?? [],
    conditions: memory?.conditions ?? []
  }
}

type KnowledgeDraft = ReturnType<typeof knowledgeDraft>

export function invalidPeriod(draft: KnowledgeDraft): boolean {
  return !!draft.validFrom && !!draft.validUntil && new Date(draft.validUntil) <= new Date(draft.validFrom)
}

export function knowledgePayload(draft: KnowledgeDraft) {
  return {
    domains: draft.domains
      .split(/[,，]/)
      .map((d) => d.trim())
      .filter(Boolean),
    factKind: draft.factKind,
    validFrom: draft.validFrom ? new Date(draft.validFrom).toISOString() : null,
    validUntil: draft.validUntil ? new Date(draft.validUntil).toISOString() : null,
    aliases: draft.aliases.map(({ tag, alias }) => ({ tag: tag.trim(), alias: alias.trim() })),
    conditions: draft.conditions.map(({ key, value }) => ({ key: key.trim(), value: value.trim() }))
  }
}

const fieldClass =
  'min-w-0 w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]'

export function KnowledgeFields({
  draft,
  onChange,
  domains,
  tags
}: {
  draft: KnowledgeDraft
  onChange: (value: KnowledgeDraft) => void
  domains: string[]
  tags: string
}) {
  const { locale } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const kinds: FactKind[] = ['rule', 'implementation', 'observation', 'experience']
  const tagOptions = [
    ...new Set(
      [tags, draft.domains].join(',')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ]
  return (
    <div className="space-y-3 text-caption text-[var(--ink-secondary)]">
      <div className="grid grid-cols-2 gap-3">
        <label className="space-y-1">
          <span>{zh ? '业务领域' : 'Business domains'}</span>
          <StudioCombobox
            className="w-full"
            suggestions={domains}
            value={draft.domains}
            onChange={domains => onChange({ ...draft, domains })}
            placeholder={zh ? '返现，订单' : 'Cashback, Orders'}
          />
        </label>
        <div className="space-y-1">
          <span>{zh ? '结论类型' : 'Fact type'}</span>
          <StudioSelect<FactKind | ''>
            size="md"
            ariaLabel={zh ? '结论类型' : 'Fact type'}
            className="w-full"
            options={[
              ...(draft.factKind ? [] : [{ value: '' as const, label: zh ? '未指定' : 'Unspecified' }]),
              ...kinds.map((value) => ({ value, label: factLabel(value, zh) }))
            ]}
            value={draft.factKind ?? ''}
            onChange={(factKind) => onChange({ ...draft, factKind: factKind || undefined })}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="min-w-0 space-y-1">
          <span>{zh ? '生效时间（本地）' : 'Effective from (local)'}</span>
          <input
            className={fieldClass}
            type="datetime-local"
            step="any"
            value={draft.validFrom}
            onChange={(e) => onChange({ ...draft, validFrom: e.target.value })}
          />
        </label>
        <label className="min-w-0 space-y-1">
          <span>{zh ? '失效时间（本地）' : 'Expires at (local)'}</span>
          <input
            className={fieldClass}
            type="datetime-local"
            step="any"
            value={draft.validUntil}
            onChange={(e) => onChange({ ...draft, validUntil: e.target.value })}
          />
        </label>
      </div>
      {invalidPeriod(draft) && (
        <p role="alert" className="text-rose-600 dark:text-rose-400">
          {zh ? '失效时间须晚于生效时间。' : 'Expiry must be after the effective date.'}
        </p>
      )}
      {draft.conditions.map(({ key, value }, index) => (
        <div key={index} className="flex items-center gap-2">
          <input
            className={fieldClass}
            required
            aria-label={zh ? '条件名' : 'Condition'}
            placeholder={zh ? '条件，如渠道' : 'Condition, e.g. channel'}
            value={key}
            onChange={(e) =>
              onChange({
                ...draft,
                conditions: draft.conditions.map((v, i) => (i === index ? { ...v, key: e.target.value } : v))
              })
            }
          />
          <input
            className={fieldClass}
            required
            aria-label={zh ? '条件值' : 'Value'}
            placeholder={zh ? '适用值，如官网' : 'Value, e.g. website'}
            value={value}
            onChange={(e) =>
              onChange({
                ...draft,
                conditions: draft.conditions.map((v, i) =>
                  i === index ? { ...v, value: e.target.value } : v
                )
              })
            }
          />
          <button
            type="button"
            aria-label={zh ? '删除条件' : 'Remove condition'}
            onClick={() => onChange({ ...draft, conditions: draft.conditions.filter((_, i) => i !== index) })}
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
      {draft.aliases.map(({ tag, alias }, index) => (
        <div key={index} className="flex items-center gap-2">
          <StudioSelect
            size="md"
            className="min-w-0 w-full"
            required
            ariaLabel={zh ? '领域或标签' : 'Domain or tag'}
            value={tagOptions.includes(tag) ? tag : ''}
            options={[
              { value: '', label: zh ? '选择领域或标签' : 'Select domain or tag' },
              ...tagOptions.map((name) => ({ value: name, label: name }))
            ]}
            onChange={(value) =>
              onChange({
                ...draft,
                aliases: draft.aliases.map((v, i) => (i === index ? { ...v, tag: value } : v))
              })
            }
          />
          <input
            className={fieldClass}
            required
            aria-label={zh ? '别名' : 'Alias'}
            placeholder={zh ? '含义一致的别名' : 'Equivalent alias'}
            value={alias}
            onChange={(e) =>
              onChange({
                ...draft,
                aliases: draft.aliases.map((v, i) => (i === index ? { ...v, alias: e.target.value } : v))
              })
            }
          />
          <button
            type="button"
            aria-label={zh ? '移除别名' : 'Remove alias'}
            onClick={() => onChange({ ...draft, aliases: draft.aliases.filter((_, i) => i !== index) })}
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-5 text-[var(--accent-ink)]">
        <button
          type="button"
          className="inline-flex items-center gap-1"
          onClick={() => onChange({ ...draft, conditions: [...draft.conditions, { key: '', value: '' }] })}
        >
          <Plus className="size-3" />
          {zh ? '适用条件' : 'Add condition'}
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 disabled:opacity-50"
          disabled={!tagOptions.length}
          onClick={() =>
            onChange({ ...draft, aliases: [...draft.aliases, { tag: tagOptions[0]!, alias: '' }] })
          }
        >
          <Plus className="size-3" />
          {zh ? '领域或标签别名' : 'Add alias'}
        </button>
      </div>
    </div>
  )
}
