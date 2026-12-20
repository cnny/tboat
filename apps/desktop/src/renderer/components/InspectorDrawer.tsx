import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  File,
  FileCode2,
  FileDiff,
  FileImage,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type {
  AgentKind,
  AgentModelCatalog,
  AppSettings,
  ApprovalDecision,
  BrowserStateSnapshot,
  FileChangeRecord,
  FilePreviewResult,
  OpenInAppInfo,
  LocalMessage,
  LocalSession,
  RespondAskQuestionInput,
  WorkspaceFileEntry
} from '../../shared/types'
import { getIntlLocale, t as translate, useI18n } from '../i18n'
import { getTerminalThemePreset, resolveTerminalFontFamily } from '../lib/studioPresets'
import {
  basename,
  copyText,
  formatBytes,
  type InspectorTab,
} from '../lib/utils'
import type { FileLinkHandler, FileLinkTarget } from '../../shared/file-link'
import { FilePreviewBody } from './FilePreviewBody'
import { MotionCollapse, PortalPopover } from './Motion'
import { ReviewChanges, type ReviewProject } from './ReviewChanges'
import { BrowserPanel } from './BrowserPanel'
import { SubagentInspectorPanel, SubagentTabs, type SubagentInspectorEntry } from './SubagentInspectorPanel'

const EMPTY_BROWSER_STATE: BrowserStateSnapshot = {
  tabs: [],
  activeTabId: null,
  visible: false,
  grabModeActive: false,
  aiActivity: null,
  controlServerUrl: null
}

const MIN_INSPECTOR_WIDTH = 340
const DEFAULT_STANDARD_INSPECTOR_WIDTH = 356
const DEFAULT_SUBAGENTS_INSPECTOR_WIDTH = 500
const DEFAULT_BROWSER_INSPECTOR_WIDTH = 540

interface InspectorDrawerProps {
  reviewHost: HTMLDivElement | null
  open: boolean
  activeTab: InspectorTab
  width?: number
  onWidthChange?: (width: number) => void
  settings: AppSettings
  sessionId: string | null
  spaceKey: string | undefined
  terminalReady: boolean
  reviewProjects?: ReviewProject[]
  reviewTargets?: {
    sessions: { id: string; title: string; workspacePath: string | null; projects: ReviewProject[] }[]
    stageProjects: string[]
    select: (id: string) => void
    create: () => Promise<void>
  }
  workspacePath: string | null
  openInApps: OpenInAppInfo[]
  sessionChanges: FileChangeRecord[]
  lastTurn?: LocalMessage
  onAppend: (text: string) => void
  focusedFilePath: string | null
  fileView: { tabs: FileLinkTarget[]; current: FileLinkTarget } | null
  onSelectFile: (target: FileLinkTarget) => void
  onCloseFile: (target: FileLinkTarget) => void
  onClearFocusedFile: () => void
  onPickFolder?: () => Promise<void>
  browserState?: BrowserStateSnapshot
  browserCoveredByOverlay?: boolean
  onBrowserStateChange?: (snapshot: BrowserStateSnapshot) => void
  subagentEntries?: SubagentInspectorEntry[]
  subagentSessionsById?: Record<string, LocalSession>
  selectedSubagent?: SubagentInspectorEntry | null
  subagentParentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>
  subagentHistoryTime?: string
  subagentParentTurnLive?: boolean
  onReturnToLatest?: () => void
  onSelectSubagent?: (subagentId: string) => void
  onFileLink?: FileLinkHandler
  onInspectFile?: (path: string) => void
  onRespondApproval?: (
    approvalId: string,
    decision: ApprovalDecision,
    targetSessionId?: string
  ) => Promise<void>
  onRespondAskQuestion?: (
    questionId: string,
    input: RespondAskQuestionInput,
    targetSessionId?: string
  ) => Promise<void>
  onReplySubagentQuestion?: (
    questionId: string,
    answer: string,
    parentSessionId?: string
  ) => Promise<boolean | void>
  onCancelSubagent?: (subagentId: string, parentSessionId?: string) => Promise<void>
  onPromoteSubagent?: (childSessionId: string) => Promise<void>
  onSendToSubagent?: (childSessionId: string, prompt: string) => Promise<boolean>
  onRemoveQueuedSubagentMessage?: (childSessionId: string, queueId: string) => Promise<void>
  onSubagentWorktreeRemoved?: (childSessionId: string) => void
}

function fileIcon(entry: WorkspaceFileEntry) {
  if (entry.isDirectory) return Folder
  const ext = (entry.extension || '').toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'].includes(ext)) {
    return FileImage
  }
  if (['.md', '.mdx', '.txt', '.doc', '.docx', '.pdf', '.csv'].includes(ext)) {
    return FileText
  }
  if (
    [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.py',
      '.go',
      '.rs',
      '.java',
      '.json',
      '.yaml',
      '.yml',
      '.css',
      '.html',
      '.sql',
      '.sh'
    ].includes(ext)
  ) {
    return FileCode2
  }
  return File
}

function normalizeChangePath(filePath: string, workspacePath: string | null): string {
  const clean = filePath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!workspacePath) return clean
  const normRoot = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (clean.startsWith(`${normRoot}/`)) {
    return clean.slice(normRoot.length + 1)
  }
  return clean
}

function joinWorkspacePath(root: string, rel: string): string {
  if (!rel) return root
  if (rel.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rel)) return rel
  const cleanRoot = root.replace(/[/\\]+$/, '')
  const cleanRel = rel.replace(/^[/\\]+/, '')
  return `${cleanRoot}/${cleanRel}`
}

function FileLinkPreview({ workspacePath, target }: {
  workspacePath: string | null
  target: FileLinkTarget
}) {
  const [preview, setPreview] = useState<FilePreviewResult | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    setPreview(null)
    setError('')
    void window.tboat.workspace.fileLinkAction(workspacePath, target.path, 'preview').then(result => {
      if (!cancelled) setPreview(result)
    }).catch(err => {
      if (!cancelled) setError(String(err))
    })
    return () => { cancelled = true }
  }, [workspacePath, target.path])

  return error ? <p className="p-3 text-caption text-rose-600">{error}</p>
    : <FilePreviewBody preview={preview} loadingPreview={!preview} line={target.line} />
}

// ─── Files Tab (Compact Search + Tree + Inline Preview) ─────────────────────

function FilesTab({
  workspacePath,
  openInApps,
  onPickFolder
}: {
  workspacePath: string | null
  openInApps: OpenInAppInfo[]
  onPickFolder?: () => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [dirMap, setDirMap] = useState<Record<string, WorkspaceFileEntry[]>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const [selectedRel, setSelectedRel] = useState<string | null>(null)
  const [preview, setPreview] = useState<FilePreviewResult | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [filterQuery, setFilterQuery] = useState('')
  const [searchResults, setSearchResults] = useState<WorkspaceFileEntry[]>([])
  const [searching, setSearching] = useState(false)
  const [openInOpen, setOpenInOpen] = useState(false)
  const openInTriggerRef = useRef<HTMLButtonElement | null>(null)

  const availableApps = useMemo(() => openInApps.filter((a) => a.available), [openInApps])

  const loadDir = useCallback(
    async (relDir: string) => {
      if (!workspacePath || !window.tboat?.workspace) return
      setLoadingDirs((prev) => ({ ...prev, [relDir]: true }))
      setError(null)
      try {
        const list = await window.tboat.workspace.listFiles(workspacePath, relDir || undefined)
        const sorted = [...list].sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
          return a.name.localeCompare(b.name, getIntlLocale())
        })
        setDirMap((prev) => ({ ...prev, [relDir]: sorted }))
      } catch (err) {
        setError(err instanceof Error ? err.message : translate('inspector.files.loadDirError'))
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [relDir]: false }))
      }
    },
    [workspacePath]
  )

  useEffect(() => {
    setDirMap({})
    setExpanded({})
    setSelectedRel(null)
    setPreview(null)
    setFilterQuery('')
    setSearchResults([])
    setError(null)
    if (workspacePath) void loadDir('')
  }, [workspacePath, loadDir])

  const openFilePreviewByRel = useCallback(
    async (relPath: string) => {
      if (!workspacePath || !window.tboat?.workspace) return
      const cleanRel = normalizeChangePath(relPath, workspacePath)
      setSelectedRel(cleanRel)
      setLoadingPreview(true)
      try {
        const res = await window.tboat.workspace.readFilePreview(workspacePath, cleanRel)
        setPreview(res)
      } catch (err) {
        setPreview({
          ok: false,
          path: joinWorkspacePath(workspacePath, cleanRel),
          name: basename(cleanRel),
          kind: 'binary',
          size: 0,
          error: err instanceof Error ? err.message : translate('inspector.files.previewError')
        })
      } finally {
        setLoadingPreview(false)
      }
    },
    [workspacePath]
  )

  useEffect(() => {
    const q = filterQuery.trim()
    if (!q || !workspacePath || !window.tboat?.workspace?.searchFiles) {
      setSearchResults([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(async () => {
      try {
        const hits = await window.tboat.workspace.searchFiles(workspacePath, q, 40)
        if (!cancelled) setSearchResults(hits || [])
      } catch {
        if (!cancelled) setSearchResults([])
      } finally {
        if (!cancelled) setSearching(false)
      }
    }, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [filterQuery, workspacePath])

  const handleSelectFile = useCallback(
    async (entry: WorkspaceFileEntry) => {
      if (!workspacePath || !window.tboat?.workspace) return
      if (entry.isDirectory) {
        const nextOpen = !expanded[entry.relPath]
        setExpanded((prev) => ({ ...prev, [entry.relPath]: nextOpen }))
        if (nextOpen && !dirMap[entry.relPath]) await loadDir(entry.relPath)
        return
      }
      await openFilePreviewByRel(entry.relPath)
    },
    [workspacePath, expanded, dirMap, loadDir, openFilePreviewByRel]
  )

  const handleRefresh = useCallback(() => {
    if (!workspacePath) return
    setDirMap({})
    setExpanded({})
    void loadDir('')
  }, [workspacePath, loadDir])

  const handleCopyPreview = useCallback(async () => {
    if (!preview?.content) return
    const ok = await copyText(preview.content)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }, [preview])

  const renderTree = (relDir: string, depth: number): React.ReactNode => {
    const entries = dirMap[relDir] || []
    if (entries.length === 0 && !loadingDirs[relDir]) {
      if (depth === 0) {
        return (
          <div className="px-4 py-8 text-center text-caption text-[var(--ink-muted)]">
            {t('inspector.files.folderEmpty')}
          </div>
        )
      }
      return (
        <div
          className="py-1 text-micro text-[var(--ink-muted)]"
          style={{ paddingLeft: `${12 + depth * 14}px` }}
        >
          {t('inspector.files.subFolderEmpty')}
        </div>
      )
    }

    return entries.map((entry) => {
      const isOpen = !!expanded[entry.relPath]
      const isSelected = selectedRel === entry.relPath
      const Icon = entry.isDirectory ? (isOpen ? FolderOpen : Folder) : fileIcon(entry)
      const isDirLoading = !!loadingDirs[entry.relPath]

      return (
        <div key={entry.relPath}>
          <button
            type="button"
            onClick={() => void handleSelectFile(entry)}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={`mx-1.5 flex h-7 w-[calc(100%-12px)] items-center gap-1.5 rounded-lg pr-2 text-left text-caption transition-colors ${
              isSelected
                ? 'bg-[var(--bg-active)] font-medium text-[var(--ink-primary)]'
                : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
            }`}
          >
            {entry.isDirectory ? (
              isDirLoading ? (
                <Loader2 strokeWidth={1.5} className="size-3 shrink-0 animate-spin text-[var(--ink-muted)]" />
              ) : (
                <ChevronRight strokeWidth={1.5}
                  className={`size-3 shrink-0 text-[var(--ink-muted)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    isOpen ? 'rotate-90' : ''
                  }`}
                />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            <Icon
              strokeWidth={1.5}
              className={`size-3.5 shrink-0 ${
                isSelected ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
              }`}
            />
            <span className="flex-1 truncate">{entry.name}</span>
            {!entry.isDirectory && entry.size > 0 && (
              <span className="shrink-0 font-mono text-micro text-[var(--ink-muted)]">
                {formatBytes(entry.size)}
              </span>
            )}
          </button>
          {entry.isDirectory && (
            <MotionCollapse open={isOpen} unmountOnExit>
              {renderTree(entry.relPath, depth + 1)}
            </MotionCollapse>
          )}
        </div>
      )
    })
  }

  if (!workspacePath) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <FolderOpen strokeWidth={1.5} className="mb-3 size-6 text-[var(--ink-muted)]" />
        <div className="text-body-sm font-medium text-[var(--ink-primary)]">
          {t('inspector.files.noWorkspaceTitle')}
        </div>
        {onPickFolder && (
          <>
            <p className="mt-1 max-w-[230px] text-caption leading-relaxed text-[var(--ink-muted)]">
              {t('inspector.files.noWorkspaceDesc')}
            </p>
            <button
              type="button"
              onClick={() => void onPickFolder()}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-body-sm font-medium text-[var(--accent-fg)] transition hover:opacity-90"
            >
              <Folder strokeWidth={1.5} className="size-3.5" />
              {t('inspector.files.pickFolder')}
            </button>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact single search + actions bar */}
      <div className="flex shrink-0 items-center gap-1 px-3 pt-3 pb-1">
        <div className="inspector-input flex-1">
          <Search strokeWidth={1.5} className="size-3.5 shrink-0" />
          <input
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={t('inspector.files.filterPlaceholder', {
              name: basename(workspacePath)
            })}
            className="min-w-0 flex-1 bg-transparent text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery('')}
              aria-label={t('settings.modal.clearSearch')}
              className="studio-action studio-action-icon -mr-1.5 size-5"
            >
              <X strokeWidth={1.5} className="size-3" />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          title={t('inspector.files.refreshDir')}
          className="studio-action studio-action-icon"
        >
          <RefreshCw strokeWidth={1.5} className={`size-3.5 ${loadingDirs[''] ? 'animate-spin' : ''}`} />
        </button>

        <div className="relative shrink-0">
          <button
            ref={openInTriggerRef}
            type="button"
            onClick={() => {
              if (availableApps.length <= 1) {
                void window.tboat?.workspace.openInFinder(workspacePath)
              } else {
                setOpenInOpen((v) => !v)
              }
            }}
            title={t('inspector.files.openInExternal')}
            className="studio-action studio-action-icon"
          >
            <ExternalLink strokeWidth={1.5} className="size-3.5" />
          </button>
          <PortalPopover
            open={openInOpen && availableApps.length > 1}
            onClose={() => setOpenInOpen(false)}
            anchorRef={openInTriggerRef}
            side="bottom"
            align="right"
            sideOffset={4}
            className="w-40 rounded-xl p-1"
          >
            {availableApps.map((app) => (
              <button
                key={app.id}
                type="button"
                onClick={() => {
                  setOpenInOpen(false)
                  void window.tboat?.workspace.openInApp(workspacePath, app.id)
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <span>{app.name}</span>
                <ExternalLink strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
              </button>
            ))}
          </PortalPopover>
        </div>
      </div>

      {error && (
        <div className="border-b border-rose-500/20 bg-rose-500/5 px-3 py-1.5 text-caption text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      {/* Tree / Search Results */}
      <div
        className={`overflow-y-auto py-1 ${
          selectedRel ? 'max-h-[40%] shrink-0' : 'min-h-0 flex-1'
        }`}
      >
        {filterQuery.trim() ? (
          searching ? (
            <div className="flex items-center justify-center gap-2 py-6 text-caption text-[var(--ink-muted)]">
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
              {t('inspector.files.searching')}
            </div>
          ) : searchResults.length === 0 ? (
            <div className="py-8 text-center text-caption text-[var(--ink-muted)]">
              {t('inspector.files.noSearchMatches', { query: filterQuery })}
            </div>
          ) : (
            searchResults.map((entry) => {
              const Icon = fileIcon(entry)
              const active = selectedRel === entry.relPath
              return (
                <button
                  key={entry.relPath}
                  type="button"
                  onClick={() => void openFilePreviewByRel(entry.relPath)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors ${
                    active ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]' : 'hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Icon
                    className={`size-3.5 shrink-0 ${
                      active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div
                      className={`truncate text-caption font-medium ${
                        active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                      }`}
                    >
                      {entry.name}
                    </div>
                    {entry.relPath !== entry.name && (
                      <div className="truncate text-micro text-[var(--ink-muted)]">
                        {entry.relPath}
                      </div>
                    )}
                  </div>
                </button>
              )
            })
          )
        ) : loadingDirs[''] && !dirMap[''] ? (
          <div className="flex items-center justify-center gap-2 py-8 text-caption text-[var(--ink-muted)]">
            <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
            {t('inspector.files.loadingFiles')}
          </div>
        ) : (
          renderTree('', 0)
        )}
      </div>

      {/* Inline Preview Pane */}
      {selectedRel && (
        <div className="flex min-h-0 flex-1 flex-col border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
            <div className="min-w-0">
              <div className="truncate text-caption font-medium text-[var(--ink-primary)]">
                {basename(selectedRel)}
              </div>
              {selectedRel !== basename(selectedRel) && (
                <div className="truncate text-micro text-[var(--ink-muted)]">{selectedRel}</div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {preview?.content && (
                <button
                  type="button"
                  onClick={() => void handleCopyPreview()}
                  title={t('inspector.files.copyContent')}
                  className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  {copied ? (
                    <Check strokeWidth={1.5} className="size-3.5 text-emerald-500" />
                  ) : (
                    <Copy strokeWidth={1.5} className="size-3.5" />
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  void window.tboat?.workspace.openInFinder(
                    preview?.path || joinWorkspacePath(workspacePath, selectedRel)
                  )
                }
                title={t('inspector.files.revealInFinder')}
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <ExternalLink strokeWidth={1.5} className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedRel(null)
                  setPreview(null)
                }}
                title={t('inspector.files.closePreview')}
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <X strokeWidth={1.5} className="size-3.5" />
              </button>
            </div>
          </div>

          <FilePreviewBody preview={preview} loadingPreview={loadingPreview} />
        </div>
      )}
    </div>
  )
}

// ─── Multi-Tab Lazy Developer Terminal (Always Dark Studio Surfaces!) ───────

function SingleLazyTerminal({
  cwd,
  visible,
  restartSeq,
  settings
}: {
  cwd: string | null
  visible: boolean
  restartSeq: number
  settings: AppSettings
}): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const ptyIdRef = useRef<string | null>(null)
  const copyOnSelectRef = useRef(Boolean(settings.terminalCopyOnSelect))
  copyOnSelectRef.current = Boolean(settings.terminalCopyOnSelect)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const themePreset = useMemo(
    () => getTerminalThemePreset(settings.terminalTheme),
    [settings.terminalTheme]
  )
  const termFontFamily = useMemo(
    () => resolveTerminalFontFamily(settings.terminalFontFamily),
    [settings.terminalFontFamily]
  )

  const fitTerminal = useCallback((focus = false) => {
    const el = containerRef.current
    const term = termRef.current
    // Keep the last usable PTY size while the drawer or this tab is hidden.
    if (!el?.clientWidth || !el.clientHeight || !term || !fitRef.current) return
    try {
      fitRef.current.fit()
      if (ptyIdRef.current) {
        void window.tboat.terminal.resize(ptyIdRef.current, term.cols, term.rows)
      }
      if (focus) term.focus()
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    if (!visible) return
    const frame = requestAnimationFrame(() => fitTerminal(true))
    return () => cancelAnimationFrame(frame)
  }, [visible, fitTerminal])

  // Live-update xterm options without killing active PTY sessions!
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    try {
      term.options.fontSize = settings.terminalFontSize || 12
      term.options.fontFamily = termFontFamily
      term.options.cursorStyle = settings.terminalCursorStyle || 'block'
      term.options.cursorBlink = settings.terminalCursorBlink !== false
      term.options.scrollback = settings.terminalScrollback || 2000
      term.options.theme = themePreset.xterm
      const frame = requestAnimationFrame(() => fitTerminal())
      return () => cancelAnimationFrame(frame)
    } catch {
      // ignore
    }
  }, [
    settings.terminalFontSize,
    termFontFamily,
    settings.terminalCursorStyle,
    settings.terminalCursorBlink,
    settings.terminalScrollback,
    themePreset,
    fitTerminal
  ])

  useEffect(() => {
    const el = containerRef.current
    if (!el || !window.tboat?.terminal) return

    let disposed = false
    setErrorMsg(null)

    const term = new XTerm({
      fontSize: settings.terminalFontSize || 12,
      lineHeight: 1.4,
      fontFamily: termFontFamily,
      cursorStyle: settings.terminalCursorStyle || 'block',
      cursorBlink: settings.terminalCursorBlink !== false,
      theme: themePreset.xterm,
      scrollback: settings.terminalScrollback || 2000,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(el)
    termRef.current = term
    fitRef.current = fitAddon

    const unsubData = window.tboat.terminal.onData((ev) => {
      if (ev.ptyId === ptyIdRef.current) term.write(ev.data)
    })

    const unsubExit = window.tboat.terminal.onExit((ev) => {
      if (ev.ptyId === ptyIdRef.current) {
        term.writeln(
          `\r\n\x1b[90m[${translate('inspector.terminal.exited', { code: ev.exitCode ?? 0 })}]\x1b[0m`
        )
      }
    })

    const inputDisp = term.onData((data) => {
      if (ptyIdRef.current) void window.tboat.terminal.write(ptyIdRef.current, data)
    })

    const selectionDisp = term.onSelectionChange(() => {
      if (!copyOnSelectRef.current) return
      const selected = term.getSelection()
      if (selected) void copyText(selected)
    })

    const observer = new ResizeObserver(() => fitTerminal())
    observer.observe(el)

    void window.tboat.terminal
      .create({
        cwd: cwd || undefined,
        cols: term.cols || 80,
        rows: term.rows || 24
      })
      .then((res) => {
        if (disposed) {
          if (res.ok && res.ptyId) void window.tboat.terminal.kill(res.ptyId)
          return
        }
        if (!res.ok || !res.ptyId) {
          setErrorMsg(res.error || translate('inspector.terminal.startFailed'))
          return
        }
        ptyIdRef.current = res.ptyId
        fitTerminal(true)
      })
      .catch((err) => {
        if (disposed) return
        setErrorMsg(err instanceof Error ? err.message : translate('inspector.terminal.launchError'))
      })

    return () => {
      disposed = true
      observer.disconnect()
      inputDisp.dispose()
      selectionDisp.dispose()
      unsubData()
      unsubExit()
      const activePty = ptyIdRef.current
      ptyIdRef.current = null
      if (activePty) void window.tboat.terminal.kill(activePty)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, restartSeq, fitTerminal])

  return (
    <div
      className={visible ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
      style={{ backgroundColor: themePreset.surfaceBg }}
    >
      {errorMsg && (
        <div className="border-b border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-caption text-rose-300">
          {errorMsg}
        </div>
      )}
      <div
        className="min-h-0 flex-1 overflow-hidden p-2.5"
        style={{ backgroundColor: themePreset.surfaceBg }}
      >
        <div ref={containerRef} className="h-full w-full" />
      </div>
    </div>
  )
}

// ─── Inspector drawer ───

export function InspectorDrawer({
  reviewHost,
  open,
  activeTab: selectedTab,
  width,
  onWidthChange,
  settings,
  sessionId,
  spaceKey,
  terminalReady,
  reviewProjects,
  reviewTargets,
  workspacePath,
  openInApps,
  sessionChanges,
  lastTurn,
  onAppend,
  focusedFilePath,
  fileView,
  onSelectFile,
  onCloseFile,
  onClearFocusedFile,
  onPickFolder,
  browserState = EMPTY_BROWSER_STATE,
  browserCoveredByOverlay = false,
  onBrowserStateChange,
  subagentEntries = [],
  subagentSessionsById,
  selectedSubagent = null,
  subagentParentSession = null,
  modelCatalog,
  subagentHistoryTime,
  subagentParentTurnLive,
  onReturnToLatest,
  onSelectSubagent,
  onFileLink,
  onInspectFile,
  onRespondApproval,
  onRespondAskQuestion,
  onReplySubagentQuestion,
  onCancelSubagent,
  onPromoteSubagent,
  onSendToSubagent,
  onRemoveQueuedSubagentMessage,
  onSubagentWorktreeRemoved
}: InspectorDrawerProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const panelRef = useRef<HTMLElement>(null)
  const [phase, setPhase] = useState<'closed' | 'sliding' | 'open'>('closed')
  const mounted = open || phase !== 'closed'
  const activeTab = mounted ? selectedTab : null
  // Keep the closing panel alive and attach the native browser only at its final bounds.
  useEffect(() => {
    const slide = panelRef.current?.getAnimations()[0]
    const destination = open ? 'open' : 'closed'
    if (!slide) {
      setPhase(destination)
      return
    }
    setPhase('sliding')
    let current = true
    const finish = () => { if (current) setPhase(destination) }
    void slide.finished.then(finish, finish)
    return () => { current = false }
  }, [open])

  const currentFileTab = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open || phase !== 'open') return
    currentFileTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab, fileView?.current, open, phase])
  const terminalVisible = activeTab === 'terminal'
  const [terminalSpace, setTerminalSpace] = useState(spaceKey)
  const nextTermIdRef = useRef(2)
  const [termTabs, setTermTabs] = useState<Array<{ id: number; cwd: string | null; restartSeq: number }>>([])
  const [activeTermId, setActiveTermId] = useState<number>(1)
  const keepTerminal = terminalSpace === spaceKey && termTabs.length > 0

  useEffect(() => {
    // A shell inherits its space's credentials and keeps its own starting directory.
    if (terminalSpace !== spaceKey) {
      setTerminalSpace(spaceKey)
      setTermTabs([])
      setActiveTermId(1)
      nextTermIdRef.current = 2
    } else if (terminalVisible && terminalReady && !keepTerminal) {
      setTermTabs([{ id: 1, cwd: workspacePath, restartSeq: 0 }])
    }
  }, [terminalSpace, spaceKey, terminalVisible, terminalReady, keepTerminal, workspacePath])

  const [isResizing, setIsResizing] = useState(false)
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const defaultTabWidth =
    activeTab === 'browser'
      ? DEFAULT_BROWSER_INSPECTOR_WIDTH
      : activeTab === 'subagents'
        ? DEFAULT_SUBAGENTS_INSPECTOR_WIDTH
        : DEFAULT_STANDARD_INSPECTOR_WIDTH
  const resolvedWidth = width ?? defaultTabWidth

  const clampDrawerWidth = useCallback((rawWidth: number) => {
    const maxW =
      typeof window !== 'undefined'
        ? Math.max(MIN_INSPECTOR_WIDTH + 40, Math.floor(window.innerWidth * 0.72))
        : 920
    return Math.max(MIN_INSPECTOR_WIDTH, Math.min(maxW, Math.round(rawWidth)))
  }, [])

  const startResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!onWidthChange) return
      e.preventDefault()
      dragStartRef.current = {
        startX: e.clientX,
        startWidth: e.currentTarget.parentElement?.clientWidth ?? clampDrawerWidth(resolvedWidth)
      }
      setIsResizing(true)
    },
    [onWidthChange, clampDrawerWidth, resolvedWidth]
  )

  useEffect(() => {
    if (!isResizing || !onWidthChange) return
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMouseMove = (e: MouseEvent) => {
      const origin = dragStartRef.current
      if (!origin) return
      const delta = origin.startX - e.clientX
      onWidthChange(clampDrawerWidth(origin.startWidth + delta))
    }
    const onMouseUp = () => {
      dragStartRef.current = null
      setIsResizing(false)
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('blur', onMouseUp)
    return () => {
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('blur', onMouseUp)
    }
  }, [isResizing, onWidthChange, clampDrawerWidth])

  const themePreset = useMemo(
    () => getTerminalThemePreset(settings.terminalTheme),
    [settings.terminalTheme]
  )

  const addTermTab = () => {
    const id = nextTermIdRef.current++
    setTermTabs((prev) => [...prev, { id, cwd: workspacePath, restartSeq: 0 }])
    setActiveTermId(id)
  }

  const closeTermTab = (id: number) => {
    setTermTabs((prev) => {
      if (prev.length <= 1) return prev
      const next = prev.filter((tab) => tab.id !== id)
      if (activeTermId === id) setActiveTermId(next[next.length - 1].id)
      return next
    })
  }

  const restartActiveTerm = () => {
    setTermTabs((prev) =>
      prev.map((tab) => (tab.id === activeTermId ? { ...tab, restartSeq: tab.restartSeq + 1 } : tab))
    )
  }

  if (!mounted && !keepTerminal) return null

  const clampedWidth = clampDrawerWidth(resolvedWidth)
  // Browser tabs and a single repository's branch occupy the title bar themselves.
  const hasOwnHeader = activeTab === 'browser' ||
    (activeTab === 'changes' && !reviewTargets && (reviewProjects?.length ?? 0) <= 1)

  return (
    <div
      hidden={!mounted}
      inert={!open}
      data-open={open}
      style={{ width: clampedWidth, maxWidth: 'var(--inspector-limit)' }}
      className="inspector-drawer relative h-full shrink-0 overflow-clip"
    >
      {open && onWidthChange && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('inspector.resizeHandleAria')}
          title={t('inspector.resizeHandleTitle')}
          data-dragging={isResizing ? 'true' : 'false'}
          onMouseDown={startResize}
          onDoubleClick={() => onWidthChange(defaultTabWidth)}
          className="inspector-resize-handle"
        />
      )}
      <aside
        ref={panelRef}
        className="flex h-full w-full min-w-0 flex-col overflow-x-hidden border-l border-[var(--border-hairline)] bg-[var(--bg-recessed)] select-none"
      >
        {!hasOwnHeader && (
          <div className="inspector-header titlebar-drag py-2">
            <div className="titlebar-no-drag flex min-w-0 flex-1 items-center gap-1.5">
              {activeTab === 'preview' && fileView && (
                <div role="tablist" aria-label={t('markdown.openFile')} className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
                  {fileView.tabs.map(tab => {
                    const active = tab === fileView.current
                    const tabKey = `${tab.workspacePath ?? ''}:${tab.path}`
                    return (
                      <div
                        key={tabKey}
                        ref={active ? currentFileTab : undefined}
                        data-active={active}
                        className="inspector-tab min-w-20 max-w-56 gap-1 pr-1 data-[active=true]:shrink-0"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={active}
                          title={tab.workspacePath ? `${tab.path} (${tab.workspacePath})` : tab.path}
                          onClick={() => onSelectFile(tab)}
                          className="flex h-full min-w-0 flex-1 items-center gap-1.5"
                        >
                          {active && <File strokeWidth={1.5} className="size-3.5 shrink-0" />}
                          <span className="truncate">{basename(tab.path)}</span>
                        </button>
                        <button
                          type="button"
                          title={t('inspector.files.closePreview')}
                          aria-label={t('common.close') + ' ' + basename(tab.path)}
                          onClick={() => onCloseFile(tab)}
                          className="inspector-tab-close studio-action studio-action-icon size-4"
                        >
                          <X strokeWidth={1.5} className="size-3" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}

              {activeTab === 'files' && (
                <>
                  <Folder strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="shrink-0 text-body-sm font-medium text-[var(--ink-primary)]">
                    {t('inspector.header.files')}
                  </span>
                  {workspacePath && (
                    <span
                      className="truncate font-mono text-micro text-[var(--ink-muted)]"
                      title={workspacePath}
                    >
                      · {basename(workspacePath)}
                    </span>
                  )}
                </>
              )}

              {activeTab === 'changes' && (
                <>
                  <FileDiff strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="shrink-0 text-body-sm font-medium text-[var(--ink-primary)]">
                    {t('inspector.header.changes')}
                  </span>
                </>
              )}

              {activeTab === 'terminal' && (
                <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
                  {termTabs.map((tab) => {
                    const active = tab.id === activeTermId
                    return (
                      <div
                        key={tab.id}
                        data-active={active}
                        className="inspector-tab shrink-0"
                      >
                        <button type="button" onClick={() => setActiveTermId(tab.id)} aria-pressed={active}
                          className="flex h-full items-center gap-1.5">
                          <TerminalIcon strokeWidth={1.5} className="size-3.5" />
                          {t('inspector.terminal.tabLabel', { index: tab.id })}
                        </button>
                        {termTabs.length > 1 && (
                          <button
                            type="button"
                            aria-label={t('common.close') + ' ' + t('inspector.terminal.tabLabel', { index: tab.id })}
                            onClick={() => closeTermTab(tab.id)}
                            className="inspector-tab-close studio-action studio-action-icon size-4"
                          >
                            <X strokeWidth={1.5} className="size-3" />
                          </button>
                        )}
                      </div>
                    )
                  })}
                  <button
                    type="button"
                    onClick={addTermTab}
                    disabled={!terminalReady || !keepTerminal}
                    title={t('inspector.terminal.newTab')}
                    className="studio-action studio-action-icon"
                  >
                    <Plus strokeWidth={1.5} className="size-3.5" />
                  </button>
                </div>
              )}

              {activeTab === 'subagents' && (
                <SubagentTabs
                  entries={subagentEntries}
                  selectedId={selectedSubagent?.agent.id}
                  onSelect={onSelectSubagent}
                  modelCatalog={modelCatalog}
                  parentSession={subagentParentSession}
                />
              )}
            </div>

            {activeTab === 'terminal' && (
              <div className="titlebar-no-drag flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={restartActiveTerm}
                  title={t('inspector.terminal.restart')}
                  className="studio-action studio-action-icon"
                >
                  <RotateCcw strokeWidth={1.5} className="size-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
      {/* Tab Body */}
      <div className="flex min-h-0 flex-1 flex-col select-text">
        {activeTab === 'preview' && fileView && (
          <FileLinkPreview
            key={`${fileView.current.workspacePath ?? ''}:${fileView.current.path}`}
            workspacePath={fileView.current.workspacePath ?? workspacePath}
            target={fileView.current}
          />
        )}
        {activeTab === 'files' && (
          <div key="inspector-files" className="animate-tab-enter flex min-h-0 flex-1 flex-col">
            <FilesTab
              workspacePath={workspacePath}
              openInApps={openInApps}
              onPickFolder={onPickFolder}
            />
          </div>
        )}
        {activeTab === 'changes' && (
          <div key="inspector-changes" className="animate-tab-enter flex min-h-0 flex-1 flex-col">
            {reviewTargets ? (
              <div className="overflow-y-auto px-3 py-2 text-caption text-[var(--ink-secondary)]">
                <p className="mb-2 px-2">{locale.startsWith('zh')
                  ? '选择需求中的 Agent 会话，审查和提交该会话的代码。'
                  : 'Choose an agent chat in this requirement to review and commit its changes.'}</p>
                {reviewTargets.sessions.map(tab => (
                  <button type="button" key={tab.id} onClick={() => reviewTargets.select(tab.id)}
                    className="block w-full rounded-lg px-2 py-2 text-left hover:bg-[var(--bg-hover)]">
                    <span className="block truncate font-medium text-[var(--ink-primary)]">{tab.title}</span>
                    {tab.projects.length > 1 ? tab.projects.map(project => (
                      <span key={project.projectId} className="mt-1 flex items-center gap-1.5 text-micro text-[var(--ink-muted)]"
                        title={project.workspacePath ?? project.name}>
                        <FolderGit2 className="size-3 shrink-0" /><span className="truncate">{project.name}</span>
                      </span>
                    )) : tab.workspacePath && <span className="block truncate text-micro text-[var(--ink-muted)]" title={tab.workspacePath}>{tab.workspacePath}</span>}
                  </button>
                ))}
                {reviewTargets.stageProjects.length > 0 && (
                  <div className="mt-2 px-2 text-caption">
                    <div className="mb-1 text-micro text-[var(--ink-muted)]">{locale.startsWith('zh') ? '本阶段新会话' : 'New chats in this stage'}</div>
                    {reviewTargets.stageProjects.map((name, i) => (
                      <div key={i} className="flex h-7 items-center gap-2">
                        <FolderGit2 className="size-3.5 shrink-0" /><span className="truncate">{name}</span>
                      </div>
                    ))}
                  </div>
                )}
                <button type="button" className="mt-2 rounded-lg px-2 py-1.5 text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]"
                  onClick={() => void reviewTargets.create()}>{t('req.workbench.newTab')}</button>
              </div>
            ) : <ReviewChanges
              projects={reviewProjects}
              key={JSON.stringify([sessionId, workspacePath])}
              sessionId={sessionId}
              lastTurn={lastTurn}
              onAppend={onAppend}
              workspacePath={workspacePath}
              sessionChanges={sessionChanges}
              focusedFilePath={focusedFilePath}
              onClearFocusedFile={onClearFocusedFile}
              reviewHost={reviewHost}
            />}
          </div>
        )}
        {keepTerminal && (
          <div
            key="inspector-terminal"
            hidden={!terminalVisible}
            className="animate-tab-enter flex min-h-0 flex-1 flex-col overflow-hidden"
            style={{ backgroundColor: themePreset.surfaceBg }}
          >
            {termTabs.map((tab) => (
              <SingleLazyTerminal
                key={tab.id}
                cwd={tab.cwd}
                visible={terminalVisible && tab.id === activeTermId}
                restartSeq={tab.restartSeq}
                settings={settings}
              />
            ))}
          </div>
        )}
        {activeTab === 'browser' && (
          <div key="inspector-browser" className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <BrowserPanel
              state={browserState}
              visible={open && phase === 'open'}
              coveredByOverlay={browserCoveredByOverlay}
              resizing={isResizing}
              onStateChange={onBrowserStateChange}
            />
          </div>
        )}
        {activeTab === 'subagents' && (
          <div key="inspector-subagents" className="animate-tab-enter flex min-h-0 flex-1 flex-col overflow-hidden">
            <SubagentInspectorPanel
              key={sessionId}
              parentSessionId={sessionId}
              parentSession={subagentParentSession}
              entries={subagentEntries}
              subagentSessionsById={subagentSessionsById}
              modelCatalog={modelCatalog}
              selectedEntry={selectedSubagent}
              historyTime={subagentHistoryTime}
              parentTurnLive={subagentParentTurnLive}
              onReturnToLatest={onReturnToLatest}
              onSelectSubagent={(id) => onSelectSubagent?.(id)}
              settings={settings}
              onFileLink={onFileLink}
              onInspectFile={onInspectFile}
              onRespondApproval={onRespondApproval ?? (async () => undefined)}
              onRespondAskQuestion={onRespondAskQuestion ?? (async () => undefined)}
              onReplySubagentQuestion={onReplySubagentQuestion}
              onCancelSubagent={onCancelSubagent ?? (async () => undefined)}
              onPromoteSubagent={onPromoteSubagent ?? (async () => undefined)}
              onSendToSubagent={onSendToSubagent ?? (async () => false)}
              onRemoveQueuedSubagentMessage={onRemoveQueuedSubagentMessage}
              onSubagentWorktreeRemoved={onSubagentWorktreeRemoved}
            />
          </div>
        )}
      </div>
    </aside>
    </div>
  )
}
