import { ProjectChoices } from './RequirementProjectPicker'
import { useEffect, useState } from 'react'
import { AlertCircle, FolderPlus, Loader2, RefreshCw, Sparkles, X } from 'lucide-react'
import type { Project, RecommendSessionProjectInput, RecommendSessionProjectResult } from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'

type Props = {
  input: RecommendSessionProjectInput
  currentIds: string[]
  hasSession: boolean
  projects: Project[]
  saving: boolean
  recommend: (input: RecommendSessionProjectInput) => Promise<RecommendSessionProjectResult | null>
  onConfirm: (projectIds: string[]) => Promise<void>
  onOpenAddProject?: () => void
  onClose: () => void
}

export function ProjectRematchModal({
  input,
  currentIds,
  hasSession,
  projects,
  saving,
  recommend,
  onConfirm,
  onOpenAddProject,
  onClose
}: Props) {
  const { locale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const tr = (cn: string, en: string) => (zh ? cn : en)
  const [result, setResult] = useState<RecommendSessionProjectResult | null>()
  const [choice, setChoice] = useState<string[]>()
  const [retryNonce, setRetryNonce] = useState(0)

  useEffect(() => {
    let active = true
    setResult(undefined)
    void recommend({
      ...input,
      forceRefresh: true,
      handoffGitRefs: input.handoffGitRefs,
      siblingStageBindings: input.siblingStageBindings,
      requirementUpdatedAt: input.requirementUpdatedAt
    }).then((value) => {
      if (active) setResult(value)
    })
    return () => {
      active = false
    }
  }, [input, recommend, retryNonce])

  const preferred = result?.recommendedProjectId ?? null
  const canPreselect = Boolean(
    preferred && (result?.confidence === 'high' || result?.confidence === 'medium')
  )
  // Default to replacing a wrong/unbound selection with the matched repo; users can still multi-select via checkboxes.
  const defaultSelected = canPreselect && preferred
    ? (currentIds.includes(preferred) ? currentIds : [preferred])
    : currentIds
  const selected = choice ?? defaultSelected

  const rank = (id: string) => (id === preferred ? 0 : currentIds.includes(id) ? 1 : 2)
  const available = projects.filter((p) => !p.archived).sort((a, b) => rank(a.id) - rank(b.id))
  const suggestion = preferred ? available.find((p) => p.id === preferred) ?? null : null
  const heading = tr('选择本地项目', 'Choose a local project')

  const confidenceBadge =
    result?.confidence === 'high'
      ? {
          label: tr('高置信度', 'High confidence'),
          cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
        }
      : result?.confidence === 'medium'
        ? {
            label: tr('建议确认', 'Suggested'),
            cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
          }
        : null

  const fallbackReason =
    result === null
      ? tr('智能匹配服务暂时不可用', 'Project recommendation service unavailable')
      : result?.fallbackReason ?? null

  const noLocalRepoReason = !suggestion ? result?.noLocalRepoReason ?? null : null

  return (
    <MotionModal
      open
      onClose={saving ? undefined : onClose}
      panelClassName="w-full max-w-[520px] overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--ink-primary)] shadow-xl"
    >
      <div role="dialog" aria-modal="true" aria-label={heading}>
        <header className="flex items-center justify-between gap-3 px-5 pt-4">
          <div className="min-w-0">
            <h2 className="text-body-sm font-semibold">{heading}</h2>
            <div className="mt-1 truncate text-caption text-[var(--ink-secondary)]">
              {input.requirementCode} · {input.stageName}
            </div>
          </div>
          <button
            type="button"
            className="rounded-md p-1.5 hover:bg-[var(--bg-hover)]"
            aria-label={t('common.close')}
            onClick={onClose}
            disabled={saving}
          >
            <X className="size-4" />
          </button>
        </header>

        <div className="mx-5 my-3 space-y-2 text-caption text-[var(--ink-secondary)]" role="status">
          {result === undefined ? (
            <span className="flex items-center gap-1.5">
              <Loader2 className="size-3.5 animate-spin" />
              {t('session.newModal.recommending')}
            </span>
          ) : suggestion ? (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-3 py-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Sparkles strokeWidth={1.6} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                <strong className="font-medium text-[var(--accent-ink)]">
                  {tr('推荐', 'Recommended')} · {suggestion.name}
                </strong>
                {confidenceBadge && (
                  <span className={`rounded px-1.5 py-0.5 text-micro font-medium ${confidenceBadge.cls}`}>
                    {confidenceBadge.label}
                  </span>
                )}
              </div>
              {result?.reason && (
                <p className="mt-1 text-micro leading-relaxed text-[var(--ink-secondary)]">
                  {result.reason}
                </p>
              )}
            </div>
          ) : noLocalRepoReason ? (
            <div className="rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2">
              <div className="flex items-start gap-2">
                <AlertCircle strokeWidth={1.6} className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--ink-primary)]">
                    {tr('当前本地项目中未找到匹配仓库', 'No matching repository in local projects')}
                  </div>
                  <p className="mt-0.5 text-micro leading-relaxed text-[var(--ink-secondary)]">
                    {noLocalRepoReason}
                  </p>
                  {onOpenAddProject && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose()
                        onOpenAddProject()
                      }}
                      className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-control)] bg-[var(--bg-card)] px-2.5 text-micro font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <FolderPlus strokeWidth={1.6} className="size-3.5" />
                      <span>{tr('添加本地项目', 'Add local project')}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            result?.reason && <p className="leading-relaxed">{result.reason}</p>
          )}

          {fallbackReason && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 py-1.5 text-micro text-[var(--ink-muted)]">
              <span className="min-w-0 flex-1 truncate" title={fallbackReason}>
                {tr('AI 智能匹配降级：', 'AI match fallback: ')}
                {fallbackReason}
              </span>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setChoice(undefined)
                  setRetryNonce((n) => n + 1)
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <RefreshCw strokeWidth={1.6} className="size-3" />
                <span>{tr('重试', 'Retry')}</span>
              </button>
            </div>
          )}
        </div>

        <div className="px-4">
          <ProjectChoices projects={available} ids={selected} disabled={saving} onChange={setChoice} />
        </div>

        <footer className="mt-4 flex items-center justify-between gap-4 border-t border-[var(--border-hairline)] px-5 py-3">
          <span className="text-micro leading-relaxed text-[var(--ink-secondary)]">
            {hasSession
              ? tr(
                  '更新当前会话及本阶段的默认项目，其他会话保持原目录。',
                  'Update this session and the stage default. Other sessions keep their directories.'
                )
              : tr(
                  '只设置本阶段的默认项目，已有会话保持原目录。',
                  'Change the stage default. Existing sessions keep their directories.'
                )}
          </span>
          <button
            type="button"
            className="studio-press studio-primary h-8 shrink-0 rounded-lg px-3 text-caption font-medium disabled:opacity-40"
            disabled={saving || (!choice && result === undefined)}
            onClick={() => void onConfirm(selected)}
          >
            {tr('确认选择', 'Confirm')}
          </button>
        </footer>
      </div>
    </MotionModal>
  )
}
