import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowRightLeft,
  Building2,
  Check,
  Folder,
  Loader2,
  MessageSquare,
  ShieldCheck,
  X
} from 'lucide-react'
import type {
  MigratePersonalDataResult,
  PersonalMigrationInventory,
  SpaceTransferMode
} from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'
import { renderProjectIcon } from './ProjectModal'
import { StudioSegmented, StudioSwitch } from './StudioControls'
import { useToast } from './Toast'

interface SpaceMigrationModalProps {
  open: boolean
  enterpriseLabel: string
  onClose: () => void
  onCompleted: (result: MigratePersonalDataResult | null) => Promise<void>
}

export function SpaceMigrationModal({
  open,
  enterpriseLabel,
  onClose,
  onCompleted
}: SpaceMigrationModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const toast = useToast()

  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [inventory, setInventory] = useState<PersonalMigrationInventory | null>(null)
  const [selectedProjectIds, setSelectedProjectIds] = useState<Set<string>>(new Set())
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<SpaceTransferMode>('move')
  const [bindWorkspaces, setBindWorkspaces] = useState(true)

  useEffect(() => {
    if (!open) return
    let active = true
    setLoading(true)
    setSelectedProjectIds(new Set())
    setSelectedSessionIds(new Set())
    setMode('move')
    setBindWorkspaces(true)
    void window.tboat?.space
      ?.getMigrationInventory()
      .then((inv) => {
        if (active) setInventory(inv)
      })
      .catch(() => {
        if (active) setInventory({ projects: [], standaloneSessions: [], totalSessionCount: 0 })
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [open])

  const projects = inventory?.projects ?? []
  const standaloneSessions = inventory?.standaloneSessions ?? []
  const selectedCount = selectedProjectIds.size + selectedSessionIds.size

  const hasSelectedFolders = useMemo(
    () => projects.some((p) => selectedProjectIds.has(p.id) && Boolean(p.folderPath)),
    [projects, selectedProjectIds]
  )

  const toggleProject = (id: string) => {
    setSelectedProjectIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSession = (id: string) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleSelectAll = () => {
    setSelectedProjectIds(new Set(projects.map((p) => p.id)))
    setSelectedSessionIds(new Set(standaloneSessions.map((s) => s.id)))
  }

  const handleClearAll = () => {
    setSelectedProjectIds(new Set())
    setSelectedSessionIds(new Set())
  }

  const handleSkip = async () => {
    setSubmitting(true)
    try {
      await window.tboat?.space?.dismissMigrationPrompt()
      await onCompleted(null)
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirm = async () => {
    if (selectedCount === 0 || !window.tboat?.space) {
      await handleSkip()
      return
    }
    setSubmitting(true)
    try {
      const res = await window.tboat.space.migratePersonalData({
        projectIds: Array.from(selectedProjectIds),
        sessionIds: Array.from(selectedSessionIds),
        mode,
        bindWorkspacesToConnector: bindWorkspaces && hasSelectedFolders
      })
      if (!res.ok) {
        toast.push({
          kind: 'error',
          title: t('space.migration.failedToast'),
          description: res.error || ''
        })
        return
      }
      toast.push({
        kind: 'success',
        title: t('space.migration.doneToast', {
          projects: res.migratedProjectCount,
          sessions: res.migratedSessionCount
        })
      })
      await onCompleted(res)
      onClose()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('space.migration.failedToast'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <MotionModal
      open={open}
      onClose={() => void handleSkip()}
      variant="dialog"
      panelClassName="studio-popover flex max-h-[86vh] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl"
    >
      {/* Header */}
      <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-ink)]">
            <ArrowRightLeft strokeWidth={1.5} className="size-3.5" />
          </div>
          <h3 className="truncate text-title-sm font-semibold text-[var(--ink-primary)]">
            {t('space.migration.title')}
          </h3>
        </div>
        <button
          type="button"
          onClick={() => void handleSkip()}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          <X strokeWidth={1.5} className="size-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        <p className="text-caption leading-relaxed text-[var(--ink-muted)]">
          {t('space.migration.subtitle')}
        </p>
        {/* Privacy / Isolation Guarantee Callout */}
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-3.5 py-2.5 text-caption text-[var(--ink-secondary)]">
          <ShieldCheck strokeWidth={1.5} className="mt-0.5 size-4 shrink-0 text-emerald-500" />
          <span className="leading-relaxed">
            {t('space.migration.safeNote', { team: enterpriseLabel })}
          </span>
        </div>

        {/* Mode selector */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption font-medium text-[var(--ink-secondary)]">
            {t('space.migration.modeLabel')}
          </span>
          <StudioSegmented
            value={mode}
            onChange={(val) => setMode(val as SpaceTransferMode)}
            options={[
              { value: 'move', label: t('space.migration.modeMove') },
              { value: 'copy', label: t('space.migration.modeCopy') }
            ]}
          />
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10 text-caption text-[var(--ink-muted)]">
            <Loader2 strokeWidth={1.5} className="mr-2 size-4 animate-spin" />
            <span>Loading...</span>
          </div>
        ) : projects.length === 0 && standaloneSessions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-8 text-center text-caption text-[var(--ink-muted)]">
            {t('space.migration.empty')}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleSelectAll}
                className="text-micro font-medium text-[var(--accent-ink)] hover:underline"
              >
                {t('space.migration.selectAll')}
              </button>
              <span className="text-micro text-[var(--ink-muted)]">·</span>
              <button
                type="button"
                onClick={handleClearAll}
                className="text-micro text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                {t('space.migration.clearAll')}
              </button>
            </div>

            {projects.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-micro font-medium text-[var(--ink-muted)]">
                  {t('space.migration.projectsHeading', { count: projects.length })}
                </div>
                <div className="space-y-1">
                  {projects.map((proj) => {
                    const checked = selectedProjectIds.has(proj.id)
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        onClick={() => toggleProject(proj.id)}
                        className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                            : 'border-[var(--border-hairline)] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <span
                          className={`flex size-4 shrink-0 items-center justify-center rounded border transition ${
                            checked
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                              : 'border-[var(--border-strong)] bg-[var(--bg-canvas)]'
                          }`}
                        >
                          {checked && <Check strokeWidth={2.5} className="size-3" />}
                        </span>
                        <span
                          className="flex size-5 shrink-0 items-center justify-center rounded-md"
                          style={{ color: proj.color || 'var(--ink-secondary)' }}
                        >
                          {renderProjectIcon(proj.icon || 'folder', 'size-3.5')}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-body-sm font-medium text-[var(--ink-primary)]">
                            {proj.name}
                          </div>
                          {proj.folderPath && (
                            <div className="flex items-center gap-1 truncate font-mono text-micro text-[var(--ink-muted)]">
                              <Folder strokeWidth={1.5} className="size-2.5 shrink-0" />
                              <span className="truncate">{proj.folderPath}</span>
                            </div>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {standaloneSessions.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-micro font-medium text-[var(--ink-muted)]">
                  {t('space.migration.standaloneHeading', { count: standaloneSessions.length })}
                </div>
                <div className="max-h-[180px] space-y-1 overflow-y-auto pr-0.5">
                  {standaloneSessions.map((sess) => {
                    const checked = selectedSessionIds.has(sess.id)
                    return (
                      <button
                        key={sess.id}
                        type="button"
                        onClick={() => toggleSession(sess.id)}
                        className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                            : 'border-[var(--border-hairline)] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <span
                          className={`flex size-4 shrink-0 items-center justify-center rounded border transition ${
                            checked
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                              : 'border-[var(--border-strong)] bg-[var(--bg-canvas)]'
                          }`}
                        >
                          {checked && <Check strokeWidth={2.5} className="size-3" />}
                        </span>
                        <MessageSquare strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-body-sm font-medium text-[var(--ink-primary)]">
                            {sess.title || t('common.newChat')}
                          </div>
                          {sess.lastMessagePreview && (
                            <div className="truncate text-micro text-[var(--ink-muted)]">
                              {sess.lastMessagePreview}
                            </div>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {hasSelectedFolders && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-caption font-medium text-[var(--ink-primary)]">
                    {t('space.migration.bindWorkspaces')}
                  </div>
                  <div className="text-micro text-[var(--ink-muted)]">
                    {t('space.migration.bindWorkspacesDesc')}
                  </div>
                </div>
                <StudioSwitch
                  checked={bindWorkspaces}
                  onChange={setBindWorkspaces}
                  ariaLabel={t('space.migration.bindWorkspaces')}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleSkip()}
          className="studio-press inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          {t('space.migration.skipBtn')}
        </button>
        <button
          type="button"
          disabled={submitting || selectedCount === 0}
          onClick={() => void handleConfirm()}
          className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-45"
        >
          {submitting ? (
            <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
          ) : (
            <Building2 strokeWidth={1.5} className="size-3.5" />
          )}
          <span>{t('space.migration.confirmBtn', { count: selectedCount })}</span>
        </button>
      </div>
    </MotionModal>
  )
}
