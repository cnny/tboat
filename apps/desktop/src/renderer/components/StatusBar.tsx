import { agentName } from '@tboat/protocol'
import type { EnabledAgents } from '../../shared/types'
import React, { useEffect, useRef, useState } from 'react'
import { FolderOpen, GitBranch, Loader2, Monitor, Trash2 } from 'lucide-react'
import type {
  AgentKind,
  AiProviderStatus,
  ComputerActiveControl,
  LocalSession,
  QuotaDisplayMode,
  QuotaSummaryState,
  TboatDesktopUpdateStatus,
  TboatSpaceState,
  WorktreeStatusInfo
} from '../../shared/types'
import { useI18n } from '../i18n'
import { basename, formatDurationMs } from '../lib/utils'
import { PortalPopover } from './Motion'
import { QuotaStatusPills } from './QuotaPopover'
import { WorktreeReview } from './PersonalWorktree'

const SHORT_APP_NAMES: Record<string, string> = {
  'Google Chrome': 'Chrome',
  'Google Chrome Canary': 'Chrome Canary',
  'Google Chrome Beta': 'Chrome Beta',
  'Microsoft Edge': 'Edge',
  'Brave Browser': 'Brave',
  'Mozilla Firefox': 'Firefox'
}

const BROWSER_TITLE_SUFFIX_RE =
  /\s+[-–—]\s+(?:Google Chrome(?:\s+(?:Canary|Beta|Dev))?(?:\s+[-–—]\s+[^-–—]+)?|Microsoft\u200B?\s+Edge|Brave(?:\s+Browser)?|Arc|Safari|Mozilla Firefox|Firefox|Vivaldi|Opera)$/i

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cleanComputerWindowTitle(windowTitle: string | null, appName: string): string {
  let cleaned = (windowTitle ?? '').trim()
  if (!cleaned) return ''
  cleaned = cleaned.replace(BROWSER_TITLE_SUFFIX_RE, '').trim()
  const trimmedApp = appName.trim()
  if (trimmedApp) {
    const appSuffixRe = new RegExp(`\\s+[-–—]\\s+${escapeRegExp(trimmedApp)}$`, 'i')
    cleaned = cleaned.replace(appSuffixRe, '').trim()
  }
  return cleaned
}

function formatComputerControlDisplay(control: ComputerActiveControl): {
  target: string
  tooltip: string
} {
  const rawApp = control.appName.trim()
  const rawTitle = (control.windowTitle ?? '').trim()
  const shortApp = SHORT_APP_NAMES[rawApp] ?? rawApp
  const cleanedTitle = cleanComputerWindowTitle(rawTitle, rawApp)
  const titleSameAsApp =
    !cleanedTitle ||
    cleanedTitle.toLowerCase() === rawApp.toLowerCase() ||
    cleanedTitle.toLowerCase() === shortApp.toLowerCase()
  const target = titleSameAsApp
    ? shortApp || cleanedTitle
    : shortApp
      ? `${shortApp} · ${cleanedTitle}`
      : cleanedTitle
  const tooltip =
    rawApp && rawTitle && rawTitle !== rawApp
      ? `${rawApp} · ${rawTitle}`
      : rawApp || rawTitle
  return { target, tooltip }
}

interface StatusBarProps {
  agent: AgentKind
  provider?: AiProviderStatus
  activeAccountLabel?: string | null
  available: boolean
  session: LocalSession | null
  workspacePath: string | null
  activeProjectName?: string | null
  spaceState: TboatSpaceState | null
  enterpriseOnline: boolean
  skillsCount: number
  version: string
  desktopUpdateStatus?: TboatDesktopUpdateStatus | null
  showDuration: boolean
  quota?: QuotaSummaryState | null
  quotaDisplayMode?: QuotaDisplayMode
  showQuota?: boolean
  enabledAgents?: EnabledAgents
  quotaPopoverOpen?: boolean
  quotaTriggerRef?: React.RefObject<HTMLButtonElement | null>
  computerActiveControl?: ComputerActiveControl | null
  onToggleQuotaPopover?: () => void
  onOpenComputerSettings?: () => void
  onOpenProviders: () => void
  onOpenEnterprise: () => void
  onOpenSystemSettings?: () => void
  onToggleSpace?: () => void
  onWorktreeCleaned?: (worktreePath: string, detached?: boolean) => void
}

export function StatusBar({
  agent,
  provider,
  activeAccountLabel = null,
  available,
  session,
  workspacePath,
  activeProjectName = null,
  spaceState,
  enterpriseOnline,
  skillsCount,
  version,
  desktopUpdateStatus = null,
  showDuration,
  quota = null,
  quotaDisplayMode = 'used',
  showQuota = true,
  enabledAgents,
  quotaPopoverOpen = false,
  quotaTriggerRef,
  computerActiveControl = null,
  onToggleQuotaPopover,
  onOpenComputerSettings,
  onOpenProviders,
  onOpenEnterprise,
  onOpenSystemSettings,
  onToggleSpace,
  onWorktreeCleaned
}: StatusBarProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const [wtMenuOpen, setWtMenuOpen] = useState(false)
  const [wtStatus, setWtStatus] = useState<WorktreeStatusInfo | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [cleanupBlocked, setCleanupBlocked] = useState<{
    dirtyCount: number
    dirtyFiles: string[]
  } | null>(null)
  const [cleanupError, setCleanupError] = useState<string | null>(null)
  const wtTriggerRef = useRef<HTMLButtonElement | null>(null)

  const worktreePath = session?.worktreePath || null
  const worktreeBranch = session?.worktreeBranch || null

  useEffect(() => { setWtMenuOpen(false) }, [session?.id])

  useEffect(() => {
    if (!wtMenuOpen || !worktreePath || session?.personalWorktree) return
    setCleanupBlocked(null)
    setCleanupError(null)
    void window.tboat?.worktrees
      ?.getStatus(worktreePath)
      .then(setWtStatus)
      .catch(() => setWtStatus(null))
  }, [wtMenuOpen, worktreePath, session?.personalWorktree])

  const handleCleanup = async (force = false) => {
    if (!worktreePath || !window.tboat?.worktrees) return
    setCleaning(true)
    setCleanupError(null)
    try {
      const res = await window.tboat.worktrees.cleanup(worktreePath, { force })
      if (res.ok && res.removed) {
        setWtMenuOpen(false)
        onWorktreeCleaned?.(worktreePath)
      } else if (res.blockedDirty) {
        setCleanupBlocked({
          dirtyCount: res.dirtyCount ?? 0,
          dirtyFiles: res.dirtyFiles ?? []
        })
      } else {
        setCleanupError(res.error || t('req.worktree.cleanupFailed'))
      }
    } finally {
      setCleaning(false)
    }
  }

  const running = (session?.status === 'running' && !session.backgroundTaskCount) || session?.status === 'waiting_approval'
  const needsLogin = provider?.authStatus === 'unauthenticated'
  const status = running
    ? 'running'
    : !available
      ? 'unavailable'
      : needsLogin
        ? 'unauthenticated'
        : provider?.authStatus === 'authenticated'
          ? 'ready'
          : 'unknown'
  const dot =
    status === 'ready' ? 'bg-emerald-500' : status === 'unavailable' ? 'bg-rose-500' : 'bg-amber-500'
  const engine = agentName(agent)
  const changes = session?.changedFiles?.length ?? 0
  const duration = showDuration ? formatDurationMs(session?.lastTurnDurationMs) : ''
  const isEnterpriseActive = spaceState?.activeKind === 'enterprise'
  const spaceLabel = isEnterpriseActive
    ? `${spaceState?.enterpriseLabel || t('space.enterprise')} · ${t(enterpriseOnline ? 'sidebar.statusOnline' : 'sidebar.statusOffline')}`
    : t('space.personalTagline')
  const computerControlDisplay = computerActiveControl
    ? formatComputerControlDisplay(computerActiveControl)
    : null

  return (
    <footer className="tboat-statusbar relative flex h-[var(--chrome-statusbar-h)] shrink-0 items-center justify-between gap-3 border-t-0 bg-[var(--bg-rail)] px-3.5 text-micro text-[var(--ink-muted)] tabular-nums select-none">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenProviders}
          title={activeAccountLabel ? `${engine} · ${activeAccountLabel}` : undefined}
          className="flex shrink-0 items-center gap-1.5 rounded px-1 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          <span className={`size-1.5 rounded-full ${dot}`} />
          <span>
            {engine} {t(`statusBar.${status}`)}
          </span>
          {activeAccountLabel && (
            <span className="hidden md:inline max-w-[130px] truncate text-[var(--ink-muted)]">
              · {activeAccountLabel}
            </span>
          )}
        </button>

        {computerActiveControl && computerControlDisplay && (
          <button
            type="button"
            onClick={onOpenComputerSettings}
            title={computerControlDisplay.tooltip}
            className={`inline-flex min-w-0 max-w-[280px] shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-micro font-medium text-emerald-700 transition-colors hover:border-emerald-500/40 hover:bg-emerald-500/15 dark:text-emerald-300 ${
              computerActiveControl.active ? '' : 'opacity-85'
            }`}
          >
            <Monitor strokeWidth={1.6} className="size-3 shrink-0" />
            <span
              className={`size-1.5 shrink-0 rounded-full bg-emerald-500 ${
                computerActiveControl.active ? 'animate-pulse motion-reduce:animate-none' : ''
              }`}
            />
            <span className="truncate">
              {t('statusBar.computerControlling', { target: computerControlDisplay.target })}
            </span>
          </button>
        )}

        {session?.personalWorktree && worktreePath && worktreeBranch ? (
          <>
            <button type="button" className="inline-flex min-w-0 items-center gap-1 rounded px-1 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              onClick={() => setWtMenuOpen(true)} title={worktreePath}>
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate font-mono">{worktreeBranch}</span>
              <span className="shrink-0 text-[var(--accent)]">{locale.startsWith('zh') ? '比较与合入' : 'Review & apply'}</span>
            </button>
            {wtMenuOpen && (
              <WorktreeReview key={session.id} session={session} onClose={() => setWtMenuOpen(false)}
                onRemoved={() => onWorktreeCleaned?.(worktreePath, true)} />
            )}
          </>
        ) : worktreePath && worktreeBranch ? (
          <div className="relative flex min-w-0 items-center">
            <button
              ref={wtTriggerRef}
              type="button"
              onClick={() => setWtMenuOpen((v) => !v)}
              title={worktreePath}
              className="inline-flex min-w-0 items-center gap-1 rounded px-1 font-mono hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <span>·</span>
              <GitBranch strokeWidth={1.5} className="size-3 shrink-0" />
              <span className="truncate">{worktreeBranch} (worktree)</span>
            </button>

            <PortalPopover
              open={wtMenuOpen}
              onClose={() => setWtMenuOpen(false)}
              anchorRef={wtTriggerRef}
              side="top"
              align="left"
              sideOffset={6}
              className="w-72 rounded-xl p-3 text-left"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-caption font-medium text-[var(--ink-primary)]">
                    {worktreeBranch}
                  </span>
                  {wtStatus && (
                    <span className="text-micro text-[var(--ink-muted)]">
                      {wtStatus.dirtyCount > 0
                        ? t('req.worktree.dirtyCount', { count: wtStatus.dirtyCount })
                        : t('req.worktree.clean')}
                    </span>
                  )}
                </div>
                <div className="truncate font-mono text-micro text-[var(--ink-muted)]" title={worktreePath}>
                  {worktreePath}
                </div>

                {cleanupBlocked && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-micro text-amber-800 dark:text-amber-300">
                    <div>
                      {t('req.worktree.blockedDirty', { count: cleanupBlocked.dirtyCount })}
                    </div>
                    {cleanupBlocked.dirtyFiles.length > 0 && (
                      <div className="mt-1 max-h-20 overflow-y-auto font-mono opacity-80">
                        {cleanupBlocked.dirtyFiles.slice(0, 8).join(', ')}
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={cleaning}
                      onClick={() => void handleCleanup(true)}
                      className="mt-1.5 rounded bg-rose-600 px-2 py-0.5 text-micro font-medium text-white hover:opacity-90"
                    >
                      {t('req.worktree.forceCleanup')}
                    </button>
                  </div>
                )}

                {cleanupError && (
                  <div className="text-micro text-rose-600 dark:text-rose-400">{cleanupError}</div>
                )}

                <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setWtMenuOpen(false)
                      void window.tboat?.workspace?.openInFinder(worktreePath)
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <FolderOpen strokeWidth={1.5} className="size-3" />
                    <span>{t('req.worktree.openFinder')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={cleaning}
                    onClick={() => void handleCleanup(false)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-micro text-rose-600 hover:bg-rose-500/10 dark:text-rose-400 disabled:opacity-50"
                  >
                    {cleaning ? (
                      <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                    ) : (
                      <Trash2 strokeWidth={1.5} className="size-3" />
                    )}
                    <span>{t('req.worktree.cleanup')}</span>
                  </button>
                </div>
              </div>
            </PortalPopover>
          </div>
        ) : (
          workspacePath && (
            <span className="truncate" title={workspacePath}>
              · {basename(workspacePath)}
            </span>
          )
        )}

        {changes > 0 && (
          <span className="shrink-0">· {t('statusBar.changes', { count: changes })}</span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {showQuota && onToggleQuotaPopover && (
          <QuotaStatusPills
            activeAgent={agent}
            quota={quota}
            displayMode={quotaDisplayMode}
            enabledAgents={enabledAgents}
            popoverOpen={quotaPopoverOpen}
            onTogglePopover={onToggleQuotaPopover}
            triggerRef={quotaTriggerRef}
          />
        )}
        {activeProjectName && worktreePath && (
          <span className="hidden sm:inline truncate max-w-[120px]">{activeProjectName} ·</span>
        )}
        <button
          type="button"
          onClick={() => {
            if (spaceState?.enterpriseAvailable && onToggleSpace) {
              onToggleSpace()
            } else {
              onOpenEnterprise()
            }
          }}
          title={
            spaceState?.workspaceRoot
              ? t('space.isolatedTooltip', { path: spaceState.workspaceRoot })
              : undefined
          }
          className="flex items-center gap-1 rounded px-1 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          <span
            className={`size-1.5 rounded-full ${
              isEnterpriseActive
                ? enterpriseOnline
                  ? 'bg-emerald-500'
                  : 'bg-amber-500'
                : 'bg-[var(--ink-muted)]/60'
            }`}
          />
          <span>{spaceLabel}</span>
        </button>
        <span>· {skillsCount} Skills</span>
        {duration && <span>· {duration}</span>}
        {desktopUpdateStatus?.updateAvailable && desktopUpdateStatus.latestVersion ? (
          <button
            type="button"
            onClick={onOpenSystemSettings}
            title={t('settings.system.updates.available', {
              latestVersion: desktopUpdateStatus.latestVersion
            })}
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-micro font-medium text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
          >
            <span className="size-1.5 rounded-full bg-emerald-500" />
            <span>{t('statusBar.updateAvailable', { version: desktopUpdateStatus.latestVersion })}</span>
          </button>
        ) : (
          <span>· v{version}</span>
        )}
      </div>
    </footer>
  )
}
