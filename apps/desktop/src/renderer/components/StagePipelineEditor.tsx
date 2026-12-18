import React, { useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  GitMerge,
  Layers,
  Plus,
  Trash2,
  User
} from 'lucide-react'
import { useI18n } from '../i18n'
import { useConfirm } from './ConfirmDialog'
import {
  appendEditableStage,
  canMoveEditableStage,
  formatStepNo,
  moveEditableStage,
  orderTemplateStages,
  removeEditableStage,
  type EditablePipelineStage
} from '../lib/requirement-pipeline'
import type {
  RequirementTemplate,
  ServerTeamMember
} from '../lib/utils'
import { PortalPopover } from './Motion'
import { StageGlyph } from './RequirementFlowPrimitives'

function getInitialChar(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  return Array.from(trimmed)[0]?.toUpperCase() || '?'
}

function StageMultiAssigneePicker({
  selectedIds,
  assigneeFromOwner,
  members,
  onChange
}: {
  selectedIds: string[]
  assigneeFromOwner?: boolean
  members: ServerTeamMember[]
  onChange: (nextIds: string[]) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const emptyLabel = assigneeFromOwner ? t('req.create.ownerLabel') : t('req.board.unassigned')
  const selectedMembers = useMemo(
    () =>
      selectedIds
        .map((id) => members.find((m) => m.userId === id))
        .filter((m): m is ServerTeamMember => Boolean(m)),
    [selectedIds, members]
  )

  const toggleMember = (userId: string) => {
    const next = selectedIds.includes(userId)
      ? selectedIds.filter((id) => id !== userId)
      : [...selectedIds, userId]
    onChange(next)
  }

  return (
    <div className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={
          selectedMembers.length > 0
            ? selectedMembers.map((m) => m.displayName).join(', ')
            : emptyLabel
        }
        className={`inline-flex h-6 max-w-[120px] items-center gap-1.5 rounded-md border border-transparent px-1.5 text-micro transition-colors ${
          open
            ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
        }`}
      >
        {selectedMembers.length === 0 ? (
          <>
            <User strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
            <span className="truncate text-[var(--ink-muted)]">{emptyLabel}</span>
          </>
        ) : (
          <>
            <span className="flex shrink-0 items-center -space-x-1">
              {selectedMembers.slice(0, 3).map((m) => (
                <span
                  key={m.userId}
                  className="flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--bg-subtle)] text-micro font-medium leading-none text-[var(--ink-secondary)] ring-1 ring-[var(--bg-card)] select-none"
                >
                  {getInitialChar(m.displayName)}
                </span>
              ))}
            </span>
            <span className="truncate">
              {selectedMembers.length === 1
                ? selectedMembers[0]!.displayName
                : `${selectedMembers[0]!.displayName} +${selectedMembers.length - 1}`}
            </span>
          </>
        )}
        <ChevronDown
          strokeWidth={1.5}
          className={`size-2.5 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      <PortalPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        side="bottom"
        align="right"
        sideOffset={4}
        className="max-h-60 w-52 overflow-y-auto rounded-xl p-1"
      >
        <div className="flex items-center justify-between px-2 py-1 text-micro font-medium text-[var(--ink-muted)]">
          <span>{t('req.stage.assigneesLabel')}</span>
          {(selectedIds.length > 0 || assigneeFromOwner) && (
            <button
              type="button"
              onClick={() => onChange([])}
              className="text-micro text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              {t('req.board.unassigned')}
            </button>
          )}
        </div>
        {members.map((m) => {
          const checked = selectedIds.includes(m.userId)
          return (
            <button
              key={m.userId}
              type="button"
              onClick={() => toggleMember(m.userId)}
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption transition-colors ${
                checked
                  ? 'bg-[var(--bg-active)] font-medium text-[var(--ink-primary)]'
                  : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
              }`}
            >
              <span
                className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${
                  checked
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'border-[var(--border-strong)]'
                }`}
              >
                {checked && <Check strokeWidth={2.5} className="size-2.5" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{m.displayName}</span>
            </button>
          )
        })}
      </PortalPopover>
    </div>
  )
}

function StageDependencies({
  stage,
  previous,
  showProgress,
  onChange
}: {
  stage: EditablePipelineStage
  previous: EditablePipelineStage[]
  showProgress: boolean
  onChange: (keys: string[]) => void
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const zh = locale === 'zh-CN'
  const selected = previous.filter((item) => stage.dependsOnKeys.includes(item.localKey))
  const editable = stage.status === 'pending'
  const waiting = selected.filter((item) => item.status !== 'done' && item.status !== 'skipped')
  const names = selected.map((item) => item.name).join(zh ? '、' : ', ')
  const label = selected.length === 0
    ? (zh ? '设置前置' : 'Add prerequisites')
    : showProgress && waiting.length > 0
      ? t('req.workbench.waitingFor', { name: waiting.map((item) => item.name).join(zh ? '、' : ', ') })
      : (zh ? '前置 · ' : 'After ') + names

  if (!editable && selected.length === 0) return <></>
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={!editable}
        title={names || label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={`inline-flex h-5 min-w-0 items-center gap-1 rounded-md px-1.5 text-micro hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] ${selected.length ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink-muted)]'}`}
      >
        <GitMerge strokeWidth={1.5} className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
        {editable && <ChevronDown strokeWidth={1.5} className="size-2.5 shrink-0 opacity-60" />}
      </button>
      <PortalPopover
        open={open && editable}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        side="bottom"
        align="left"
        sideOffset={4}
        className="max-h-64 w-64 overflow-y-auto rounded-xl p-1"
      >
        <div className="px-2 py-1.5 text-micro leading-relaxed text-[var(--ink-muted)]">
          {zh
            ? '勾选的阶段全部完成或跳过后，才能开始本阶段。留空可并行。'
            : 'This stage can start once all selected stages are done or skipped. Leave empty for parallel work.'}
        </div>
        {previous.map((item, index) => {
          const checked = stage.dependsOnKeys.includes(item.localKey)
          return (
            <label
              key={item.localKey}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-caption text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={!checked && !item.name.trim()}
                onChange={() => onChange(checked
                  ? stage.dependsOnKeys.filter((key) => key !== item.localKey)
                  : [...stage.dependsOnKeys, item.localKey]
                )}
                className="accent-[var(--accent)]"
              />
              <span className="font-mono text-micro text-[var(--ink-muted)]">{formatStepNo(index + 1)}</span>
              <span className="min-w-0 flex-1 truncate">{item.name || t('req.stage.namePlaceholder')}</span>
              {showProgress && <StageGlyph status={item.status} size="sm" />}
            </label>
          )
        })}
      </PortalPopover>
    </>
  )
}

export interface StagePipelineEditorProps {
  stages: EditablePipelineStage[]
  onChange: (next: EditablePipelineStage[]) => void
  members: ServerTeamMember[]
  showStatusGlyph?: boolean
  renderStageStatus?: (row: EditablePipelineStage) => React.ReactNode
  appendTemplates?: boolean
  getStageHasHandoffs?: (row: EditablePipelineStage) => boolean
  heading?: string
  templates?: RequirementTemplate[]
  onApplyTemplate?: (template: RequirementTemplate) => void
  fillUnassignedUserId?: string | null
  headerExtraActions?: React.ReactNode
  renderStageInlineActions?: (row: EditablePipelineStage) => React.ReactNode
  renderStageBelow?: (row: EditablePipelineStage) => React.ReactNode
}

export function StagePipelineEditor({
  stages,
  onChange,
  members,
  showStatusGlyph = false,
  renderStageStatus,
  appendTemplates = false,
  getStageHasHandoffs,
  heading,
  templates = [],
  onApplyTemplate,
  fillUnassignedUserId,
  headerExtraActions,
  renderStageInlineActions,
  renderStageBelow
}: StagePipelineEditorProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const confirm = useConfirm()
  const zh = locale === 'zh-CN'

  const [tplMenuOpen, setTplMenuOpen] = useState(false)
  const tplTriggerRef = useRef<HTMLButtonElement | null>(null)

  const memberNameById = useMemo(
    () => new Map(members.map((m) => [m.userId, m.displayName])),
    [members]
  )

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] shadow-xs">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-caption font-medium text-[var(--ink-secondary)]">
            {heading ?? t('req.create.stagesTitle')}
          </span>
          <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">
            {t('req.pipeline.stageCount', { count: stages.length })}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {/* ONLY render "Fill from template" when team has created >= 1 template */}
          {templates.length > 0 && onApplyTemplate && (
            <>
              <button
                ref={tplTriggerRef}
                type="button"
                onClick={() => setTplMenuOpen((v) => !v)}
                aria-expanded={tplMenuOpen}
                className={`inline-flex h-6 items-center gap-1 rounded-[5px] border border-transparent px-2 text-micro transition-colors ${
                  tplMenuOpen
                    ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                    : 'bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Layers strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
                <span>{appendTemplates ? (zh ? '追加模板' : 'Append template') : t('req.template.fillFrom')}</span>
                <ChevronDown
                  strokeWidth={1.5}
                  className={`size-3 text-[var(--ink-muted)] transition-transform duration-150 ${
                    tplMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              <PortalPopover
                open={tplMenuOpen}
                onClose={() => setTplMenuOpen(false)}
                anchorRef={tplTriggerRef}
                side="bottom"
                align="right"
                sideOffset={4}
                minWidth={240}
                className="scroll-fade-bottom max-h-[280px] max-w-[340px] overflow-y-auto rounded-xl p-1"
              >
                {appendTemplates && (
                  <div className="px-2.5 py-1.5 text-micro text-[var(--ink-muted)]">
                    {zh ? '新阶段添加到末尾，保留现有进度和交接记录。' : 'Adds stages at the end. Existing progress and handoffs are kept.'}
                  </div>
                )}
                {templates.map((tpl) => {
                  const previewStages = orderTemplateStages(tpl.stages)
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      disabled={appendTemplates && stages.length + tpl.stages.length > 30}
                      onClick={() => {
                        setTplMenuOpen(false)
                        onApplyTemplate(tpl)
                      }}
                      className="flex w-full flex-col items-start gap-1 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                          {tpl.name}
                        </span>
                        <span className="shrink-0 font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                          {tpl.stages.length}
                        </span>
                      </div>
                      {previewStages.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 text-micro text-[var(--ink-muted)]">
                          {previewStages.map((st, idx) => {
                            const ids =
                              st.assigneeUserIds && st.assigneeUserIds.length > 0
                                ? st.assigneeUserIds
                                : st.assigneeUserId
                                  ? [st.assigneeUserId]
                                  : []
                            const names = ids
                              .map((id) => memberNameById.get(id))
                              .filter(Boolean)
                              .join(', ') || (st.assigneeFromOwner ? t('req.create.ownerLabel') : '')
                            return (
                              <span key={idx} className="inline-flex items-center gap-1">
                                {idx > 0 && <span>·</span>}
                                {st.name}
                                {st.dependsOnPositions?.length ? (
                                  <span className="inline-flex items-center gap-0.5">
                                    <GitMerge strokeWidth={1.5} className="size-2.5" />
                                    {st.dependsOnPositions.map((position) => position + 1).join(',')}
                                  </span>
                                ) : null}
                                {names ? ` (${names})` : ''}
                              </span>
                            )
                          })}
                        </div>
                      )}
                    </button>
                  )
                })}
              </PortalPopover>
            </>
          )}

          {fillUnassignedUserId && stages.some((row) => !row.assigneeUserIds.length && !row.assigneeUserId) && (
            <button
              type="button"
              onClick={() => onChange(stages.map((row) => row.assigneeUserIds.length || row.assigneeUserId
                ? row
                : { ...row, assigneeFromOwner: false, assigneeUserId: fillUnassignedUserId, assigneeUserIds: [fillUnassignedUserId] }
              ))}
              className="h-6 rounded-[5px] px-2 text-micro text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]"
            >
              {t('req.pipeline.assignRemaining')}
            </button>
          )}
          {headerExtraActions}
        </div>
      </div>

      {/* Stages and prerequisites */}
      <div className="divide-y divide-[var(--border-hairline)]">
        {stages.map((row, idx) => {
          const isRequired = stages.some((stage) => stage.dependsOnKeys.includes(row.localKey))
          const hasHistory = row.id && ((row.status !== 'pending' && row.status !== 'skipped') || getStageHasHandoffs?.(row))
          const deleteBlocked = isRequired
            ? (zh ? '请先解除其他阶段对本阶段的依赖' : 'Remove this prerequisite from other stages first')
            : hasHistory
              ? (zh ? '保留已执行或有交接记录的阶段' : 'Started stages and handoff history are preserved')
              : null
          return (
            <div key={row.localKey} className="group/row px-3.5 py-2">
              <div className="flex items-center gap-1.5 rounded-md py-0.5 transition-colors hover:bg-[var(--bg-hover)]/60">
                <span className="w-5 shrink-0 font-mono text-micro text-[var(--ink-muted)] tabular-nums select-none">
                  {formatStepNo(idx + 1)}
                </span>

                <input
                  value={row.name}
                  maxLength={100}
                  aria-invalid={Boolean((row.id || isRequired) && !row.name.trim())}
                  onChange={(e) => {
                    const val = e.target.value
                    onChange(
                      stages.map((r) => (r.localKey === row.localKey ? { ...r, name: val } : r))
                    )
                  }}
                  placeholder={t('req.stage.namePlaceholder')}
                  className="min-w-0 flex-1 rounded-[5px] border-0 bg-transparent px-1.5 py-0.5 text-body-sm font-normal text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 focus:bg-[var(--bg-elevated)] focus:ring-1 focus:ring-[var(--border-strong)] focus:outline-none"
                />

                <StageMultiAssigneePicker
                  assigneeFromOwner={row.assigneeFromOwner}
                  selectedIds={
                    row.assigneeUserIds && row.assigneeUserIds.length > 0
                      ? row.assigneeUserIds
                      : row.assigneeUserId
                        ? [row.assigneeUserId]
                        : []
                  }
                  members={members}
                  onChange={(nextIds) =>
                    onChange(
                      stages.map((r) =>
                        r.localKey === row.localKey
                          ? {
                              ...r,
                              assigneeFromOwner: false,
                              assigneeUserIds: nextIds,
                              assigneeUserId: nextIds[0] ?? ''
                            }
                          : r
                      )
                    )
                  }
                />

                {stages.length > 1 && (
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100">
                    <button
                      type="button"
                      disabled={!canMoveEditableStage(stages, idx, -1)}
                      title={t('req.stage.moveUp')}
                      onClick={() => onChange(moveEditableStage(stages, row.localKey, -1))}
                      className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-25"
                    >
                      <ArrowUp strokeWidth={1.5} className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={!canMoveEditableStage(stages, idx, 1)}
                      title={t('req.stage.moveDown')}
                      onClick={() => onChange(moveEditableStage(stages, row.localKey, 1))}
                      className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-25"
                    >
                      <ArrowDown strokeWidth={1.5} className="size-3" />
                    </button>
                  </div>
                )}

                {stages.length > 1 && (
                  <button
                    type="button"
                    disabled={Boolean(deleteBlocked)}
                    onClick={async () => {
                      if (row.id || row.name.trim()) {
                        const confirmed = await confirm({
                          title: t('req.stage.delete'),
                          details: row.name.trim() || formatStepNo(idx + 1),
                          description: t('req.stage.deleteConfirm'),
                          confirmLabel: t('common.delete'),
                          danger: true
                        })
                        if (!confirmed) return
                      }
                      onChange(removeEditableStage(stages, row.localKey))
                    }}
                    title={deleteBlocked || t('req.stage.delete')}
                    className="flex size-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 enabled:hover:bg-rose-500/10 enabled:hover:text-rose-600 disabled:text-[var(--border-strong)]"
                  >
                    <Trash2 strokeWidth={1.5} className="size-3" />
                  </button>
                )}
              </div>

              {(showStatusGlyph || idx > 0) && (
                <div className="mt-0.5 flex min-w-0 items-center gap-1 pl-8">
                  {showStatusGlyph && (renderStageStatus?.(row) ?? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-micro text-[var(--ink-muted)]">
                      <StageGlyph status={row.status} size="sm" />
                      {t(`req.stageStatus.${row.status}`)}
                    </span>
                  ))}
                  {idx > 0 && (
                    <StageDependencies
                      stage={row}
                      previous={stages.slice(0, idx)}
                      showProgress={showStatusGlyph}
                      onChange={(dependsOnKeys) => onChange(
                        stages.map((r) => r === row ? { ...r, dependsOnKeys } : r)
                      )}
                    />
                  )}
                  {renderStageInlineActions && (
                    <div className="ml-auto shrink-0">{renderStageInlineActions(row)}</div>
                  )}
                </div>
              )}
              {renderStageBelow?.(row)}
            </div>
          )
        })}
      </div>

      {/* Footer: + Add Stage */}
      <div className="border-t border-[var(--border-hairline)] px-3.5 py-2">
        <button
          type="button"
          disabled={stages.length >= 30}
          onClick={() => onChange(appendEditableStage(stages))}
          className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-transparent bg-transparent px-2 text-micro font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          <Plus strokeWidth={1.5} className="size-3" />
          <span>{t('req.pipeline.addStage')}</span>
        </button>
      </div>
    </div>
  )
}
