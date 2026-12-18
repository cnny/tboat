import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  ExternalLink,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Lock,
  NotebookPen,
  Paperclip,
  Pencil,
  RefreshCw,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  X,
  XCircle
} from 'lucide-react'
import {
  getPendingActionableForStage,
  isStageAssignedToUser,
  isHandoffForStage,
  orderStages,
  resolveHandoffKind,
  type StageHandoff
} from '@tboat/protocol'
import type {
  CompactStageNoteResult,
  Project,
  StageNoteSnapshot,
  StageProjectBinding,
  StageProjectSuggestion,
  WorktreeStatusInfo
} from '../../shared/types'
import { extractStageNotePreview } from '../../shared/stage-note-utils'
import { useI18n } from '../i18n'
import {
  formatDateTime,
  type Requirement,
  type RequirementNotification,
  type RequirementStage,
  type RequirementStageContextResponse
} from '../lib/utils'
import ReactMarkdown from 'react-markdown'
import { MotionModal } from './Motion'
import {
  DispatchKindBadge,
  DispatchStatusBadge,
  REQ_TONE_STYLES,
  StageActionMenu,
  type StageActionMenuProps
} from './RequirementFlowPrimitives'
import { ReviewRequests } from './ReviewRequests'
import { RichMarkdown } from './RichMarkdown'
import { RequirementProjectPicker } from './RequirementProjectPicker'

type Reading = { kind: 'prd' } | { kind: 'note'; stageId: string } | { kind: 'handoff'; id: string }

const iconButton = 'studio-action studio-action-icon'
const textButton = 'studio-action shrink-0 px-1.5'
const heading = 'flex min-w-0 items-center gap-2 text-body-sm font-semibold text-[var(--ink-primary)]'

// A non-interactive excerpt. Never mount a diagram, an image or an interactive link in a list row.
function Excerpt({ markdown }: { markdown: string }) {
  return (
    <div className="line-clamp-2 text-caption leading-relaxed break-words text-[var(--ink-secondary)]">
      <ReactMarkdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed>
        {markdown.trim().slice(0, 300)}
      </ReactMarkdown>
    </div>
  )
}

export interface RequirementInspectorPanelProps {
  requirement: Requirement
  activeStage: RequirementStage
  stageContext: RequirementStageContextResponse | null
  pendingChangeNotifications?: RequirementNotification[]
  currentUserId: string | null
  localProjects: Project[]
  projectIds: string[]
  projectSelectionLocked: boolean
  stageBinding: StageProjectBinding | null
  stageProjectSuggestion?: StageProjectSuggestion | null
  worktreePath: string | null
  worktreeBranch: string | null
  ensuringWorktree: boolean
  busyStageId?: string | null
  onFocusOwnStage: (stageId: string) => void
  onReviewRework: React.ComponentProps<typeof ReviewRequests>['onReview']
  onTransitionStage: StageActionMenuProps['onTransitionStage']
  onCompleteStage: StageActionMenuProps['onCompleteStage']
  onBindLocalProjects: (ids: string[]) => Promise<void>
  onRematchLocalProject: () => Promise<void>
  onAcceptStageProjectSuggestion?: (projectId: string) => void | Promise<void>
  onOpenAddProject?: () => void
  onWorktreeCleaned: (worktreePath: string) => Promise<void>
  onQuoteToChat: (markdown: string) => void
  onLocateInGroupChat?: (handoffId: string) => void
  onCompactStageNote?: (requirementId: string, stageId: string) => Promise<CompactStageNoteResult | void>
  onToggleStageNoteLock?: (requirementId: string, stageId: string, locked: boolean) => Promise<void>
  onRevertStageNote?: (requirementId: string, stageId: string) => Promise<void>
  stageNoteCompacting?: boolean
  onOpenInBoard: () => void
  onClose?: () => void
}

export function RequirementInspectorPanel({
  requirement,
  activeStage,
  stageContext,
  pendingChangeNotifications = [],
  currentUserId,
  localProjects,
  projectIds,
  projectSelectionLocked,
  stageBinding,
  stageProjectSuggestion = null,
  worktreePath,
  worktreeBranch,
  ensuringWorktree,
  busyStageId = null,
  onFocusOwnStage,
  onReviewRework,
  onTransitionStage,
  onCompleteStage,
  onBindLocalProjects,
  onRematchLocalProject,
  onAcceptStageProjectSuggestion,
  onOpenAddProject,
  onWorktreeCleaned,
  onQuoteToChat,
  onLocateInGroupChat,
  onCompactStageNote,
  onToggleStageNoteLock,
  onRevertStageNote,
  stageNoteCompacting = false,
  onOpenInBoard,
  onClose
}: RequirementInspectorPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [tab, setTab] = useState<'overview' | 'documents' | 'collaboration'>('overview')
  const [reading, setReading] = useState<Reading | null>(null)

  const [expandedStageIds, setExpandedStageIds] = useState<Record<string, boolean>>({})
  const [rematching, setRematching] = useState(false)
  const [acceptingSuggestion, setAcceptingSuggestion] = useState(false)
  const [wtStatus, setWtStatus] = useState<WorktreeStatusInfo | null>(null)
  const [cleaningWt, setCleaningWt] = useState(false)
  const [cleanupBlocked, setCleanupBlocked] = useState<{
    dirtyCount: number
    dirtyFiles: string[]
  } | null>(null)
  const [cleanupError, setCleanupError] = useState<string | null>(null)
  const [stageNotes, setStageNotes] = useState(() => new Map<string, StageNoteSnapshot | null>())
  const currentNote = stageNotes.get(activeStage.id)
  const stageNote = currentNote?.requirementId === requirement.id ? currentNote : null
  const loadingNote = !stageNotes.has(activeStage.id)
  const [editingNote, setEditingNote] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [clearingNote, setClearingNote] = useState(false)
  const [noteError, setNoteError] = useState<string | null>(null)
  const [modalEditingNote, setModalEditingNote] = useState(false)
  const [modalNoteDraft, setModalNoteDraft] = useState('')
  const [modalSavingNote, setModalSavingNote] = useState(false)
  const [localCompacting, setLocalCompacting] = useState(false)
  const [togglingLock, setTogglingLock] = useState(false)
  const [revertingNote, setRevertingNote] = useState(false)
  const [modalNoteError, setModalNoteError] = useState<string | null>(null)
  const editingNoteRef = useRef(false)
  editingNoteRef.current = editingNote

  const updateStageNote = useCallback((stageId: string, note: StageNoteSnapshot | null) => {
    if (note && (note.requirementId !== requirement.id || note.stageId !== stageId)) return
    setStageNotes(previous => new Map(previous).set(stageId, note))
    if (!note?.markdown.trim() && !note?.aiAutoUpdateLocked) {
      setReading(current => current?.kind === 'note' && current.stageId === stageId ? null : current)
    }
  }, [requirement.id])

  const readingNoteStageId = reading?.kind === 'note' ? reading.stageId : null
  useEffect(() => {
    setModalEditingNote(false)
    setModalNoteError(null)
  }, [reading?.kind, readingNoteStageId])

  useEffect(() => {
    const api = window.tboat?.requirements
    if (!api?.getStageNote) {
      updateStageNote(activeStage.id, null)
      return
    }

    let cancelled = false
    const stageIds = new Set(requirement.stages.map(stage => stage.id))
    const updated = new Set<string>()
    const unsubscribe = api.onStageNoteUpdated?.((event) => {
      if (cancelled || event.requirementId !== requirement.id || !stageIds.has(event.stageId)) return
      updated.add(event.stageId)
      updateStageNote(event.stageId, event.note)
      if (event.stageId === activeStage.id && !editingNoteRef.current) {
        setNoteError(null)
      }
    })

    // A write or clear can arrive while its original file read is still in flight.
    for (const stageId of stageIds) {
      void api.getStageNote({ requirementId: requirement.id, stageId })
        .catch(() => null)
        .then(res => {
          if (!cancelled && !updated.has(stageId)) updateStageNote(stageId, res?.ok ? res.note : null)
        })
    }

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [requirement.id, requirement.stages, activeStage.id, updateStageNote])

  useEffect(() => {
    setCleanupBlocked(null)
    setCleanupError(null)
    setWtStatus(null)
    if (!worktreePath || !window.tboat?.worktrees) return
    let cancelled = false
    void window.tboat.worktrees
      .getStatus(worktreePath)
      .then((info) => {
        if (!cancelled) setWtStatus(info)
      })
      .catch(() => {
        if (!cancelled) setWtStatus(null)
      })
    return () => {
      cancelled = true
    }
  }, [worktreePath])

  const sortedStages = useMemo(
    () => orderStages(requirement.stages),
    [requirement.stages]
  )

  const stageById = useMemo(
    () => new Map(sortedStages.map((s) => [s.id, s])),
    [sortedStages]
  )

  const doneCount = useMemo(
    () => sortedStages.filter((s) => s.status === 'done' || s.status === 'skipped').length,
    [sortedStages]
  )

  const upstreamReadiness = useMemo(() => {
    const preceding = sortedStages.filter(
      (s) => activeStage.dependsOnStageIds?.includes(s.id) && s.status !== 'skipped'
    )
    if (preceding.length === 0) return null
    const done = preceding.filter((s) => s.status === 'done').length
    const blocked = preceding.filter((s) => s.status === 'blocked').length
    return {
      done,
      total: preceding.length,
      blocked,
      allReady: done === preceding.length
    }
  }, [sortedStages, activeStage.dependsOnStageIds])

  const context = stageContext?.requirement.id === requirement.id &&
    stageContext.stage.id === activeStage.id && stageContext.requirement.updatedAt === requirement.updatedAt
    ? stageContext : null
  const allHandoffs = useMemo(() => {
    const list: StageHandoff[] =
      context?.allHandoffs.length
        ? context.allHandoffs
        : (requirement.latestHandoffs ?? [])
    return [...list].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )
  }, [context, requirement.latestHandoffs])

  const allHandoffsByStage = useMemo(() => {
    const map = new Map<string, StageHandoff[]>()
    for (const h of allHandoffs) {
      const bucket = map.get(h.fromStageId) ?? []
      bucket.push(h)
      map.set(h.fromStageId, bucket)
    }
    return map
  }, [allHandoffs])

  const dispatchedTasks = useMemo(
    () => allHandoffs.filter((h) => resolveHandoffKind(h) !== 'stage_complete'),
    [allHandoffs]
  )

  const receivedHandoffs = useMemo(() => {
    if (context) {
      return [...context.upstreamHandoffs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    }
    return allHandoffs.filter((h) => isHandoffForStage(h, activeStage, sortedStages))
  }, [context, activeStage, sortedStages, allHandoffs])

  const primaryProject = localProjects.find(p => p.id === projectIds[0])
  const currentBinding = stageBinding?.localProjectId === primaryProject?.id ? stageBinding : null

  const handleCleanupWorktree = async (force = false) => {
    if (!worktreePath || !window.tboat?.worktrees) return
    setCleaningWt(true)
    setCleanupError(null)
    try {
      const res = await window.tboat.worktrees.cleanup(worktreePath, { force })
      if (!res.ok) {
        if (res.blockedDirty) {
          setCleanupBlocked({
            dirtyCount: res.dirtyCount ?? 1,
            dirtyFiles: res.dirtyFiles ?? []
          })
        } else {
          setCleanupError(res.error || t('req.worktree.cleanupFailed'))
        }
        return
      }
      setCleanupBlocked(null)
      setWtStatus(null)
      await onWorktreeCleaned(worktreePath)
    } finally {
      setCleaningWt(false)
    }
  }

  const toggleStageExpand = (stageId: string) => {
    setExpandedStageIds((prev) => ({ ...prev, [stageId]: !prev[stageId] }))
  }

  const handleStartEditNote = () => {
    setNoteDraft(stageNote?.markdown ?? '')
    setNoteError(null)
    setEditingNote(true)
  }

  const handleSaveStageNote = async () => {
    const api = window.tboat?.requirements
    if (!api || savingNote) return
    setSavingNote(true)
    setNoteError(null)
    try {
      if (!noteDraft.trim() && api.clearStageNote) {
        const res = await api.clearStageNote({
          requirementId: requirement.id,
          stageId: activeStage.id
        })
        if (!res?.ok) {
          setNoteError(res?.error || t('req.stageNote.clearFailed'))
          return
        }
        updateStageNote(activeStage.id, null)
        setEditingNote(false)
        setNoteDraft('')
        return
      }
      if (!api.saveStageNote) return
      const res = await api.saveStageNote({
        requirementId: requirement.id,
        stageId: activeStage.id,
        markdown: noteDraft,
        requirementCode: requirement.code,
        stageName: activeStage.name
      })
      if (!res?.ok) {
        setNoteError(res?.error || t('req.stageNote.saveFailed'))
        return
      }
      updateStageNote(activeStage.id, res.note)
      setEditingNote(false)
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : t('req.stageNote.saveFailed'))
    } finally {
      setSavingNote(false)
    }
  }

  const handleClearStageNote = async () => {
    const api = window.tboat?.requirements
    if (!api?.clearStageNote || clearingNote) return
    setClearingNote(true)
    setNoteError(null)
    try {
      const res = await api.clearStageNote({
        requirementId: requirement.id,
        stageId: activeStage.id
      })
      if (!res?.ok) {
        setNoteError(res?.error || t('req.stageNote.clearFailed'))
        return
      }
      updateStageNote(activeStage.id, null)
      setEditingNote(false)
      setNoteDraft('')
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : t('req.stageNote.clearFailed'))
    } finally {
      setClearingNote(false)
    }
  }

  const handleAcceptSuggestion = async (projectId: string) => {
    if (acceptingSuggestion || projectSelectionLocked) return
    setAcceptingSuggestion(true)
    try {
      if (onAcceptStageProjectSuggestion) {
        await onAcceptStageProjectSuggestion(projectId)
      } else {
        await onBindLocalProjects([projectId])
      }
    } finally {
      setAcceptingSuggestion(false)
    }
  }

  const handleCompactStageNoteAction = async (targetStage: RequirementStage) => {
    const isBusy = stageNoteCompacting || localCompacting
    if (isBusy) return
    setLocalCompacting(true)
    setModalNoteError(null)
    try {
      if (onCompactStageNote) {
        const res = await onCompactStageNote(requirement.id, targetStage.id)
        if (res && !res.ok) {
          setModalNoteError(res.error || t('req.stageNote.compactFailed'))
        } else if (res?.note) {
          updateStageNote(targetStage.id, res.note)
        }
        return
      }
      const reqApi = window.tboat?.requirements
      if (!reqApi?.compactStageNote) return
      const res = await reqApi.compactStageNote({
        requirementId: requirement.id,
        stageId: targetStage.id,
        requirementCode: requirement.code,
        stageName: targetStage.name,
        requirementTitle: requirement.title,
        prdContent: requirement.prdContent
      })
      if (!res?.ok) {
        setModalNoteError(res?.error || t('req.stageNote.compactFailed'))
        return
      }
      if (res.note) updateStageNote(targetStage.id, res.note)
    } catch (err) {
      setModalNoteError(err instanceof Error ? err.message : t('req.stageNote.compactFailed'))
    } finally {
      setLocalCompacting(false)
    }
  }

  const handleToggleStageNoteLockAction = async (targetStageId: string, nextLocked: boolean) => {
    if (togglingLock) return
    setTogglingLock(true)
    setModalNoteError(null)
    setNoteError(null)
    try {
      if (onToggleStageNoteLock) {
        await onToggleStageNoteLock(requirement.id, targetStageId, nextLocked)
        return
      }
      const reqApi = window.tboat?.requirements
      if (!reqApi?.setStageNoteLocked) return
      const res = await reqApi.setStageNoteLocked({
        requirementId: requirement.id,
        stageId: targetStageId,
        locked: nextLocked
      })
      if (!res?.ok) {
        const msg = res?.error || t('req.stageNote.lockFailed')
        setModalNoteError(msg)
        setNoteError(msg)
        return
      }
      updateStageNote(targetStageId, res.note)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('req.stageNote.lockFailed')
      setModalNoteError(msg)
      setNoteError(msg)
    } finally {
      setTogglingLock(false)
    }
  }

  const handleRevertStageNoteAction = async (targetStageId: string) => {
    if (revertingNote) return
    setRevertingNote(true)
    setModalNoteError(null)
    try {
      if (onRevertStageNote) {
        await onRevertStageNote(requirement.id, targetStageId)
        return
      }
      const reqApi = window.tboat?.requirements
      if (!reqApi?.revertStageNote) return
      const res = await reqApi.revertStageNote({
        requirementId: requirement.id,
        stageId: targetStageId
      })
      if (!res?.ok) {
        setModalNoteError(res?.error || t('req.stageNote.revertFailed'))
        return
      }
      if (res.note) updateStageNote(targetStageId, res.note)
    } catch (err) {
      setModalNoteError(err instanceof Error ? err.message : t('req.stageNote.revertFailed'))
    } finally {
      setRevertingNote(false)
    }
  }

  const handleSaveModalNote = async (targetStage: RequirementStage) => {
    const api = window.tboat?.requirements
    if (!api || modalSavingNote) return
    setModalSavingNote(true)
    setModalNoteError(null)
    try {
      if (!modalNoteDraft.trim() && api.clearStageNote) {
        const res = await api.clearStageNote({
          requirementId: requirement.id,
          stageId: targetStage.id
        })
        if (!res?.ok) {
          setModalNoteError(res?.error || t('req.stageNote.clearFailed'))
          return
        }
        updateStageNote(targetStage.id, null)
        setModalEditingNote(false)
        setReading(null)
        return
      }
      if (!api.saveStageNote) return
      const res = await api.saveStageNote({
        requirementId: requirement.id,
        stageId: targetStage.id,
        markdown: modalNoteDraft,
        requirementCode: requirement.code,
        stageName: targetStage.name
      })
      if (!res?.ok) {
        setModalNoteError(res?.error || t('req.stageNote.saveFailed'))
        return
      }
      updateStageNote(targetStage.id, res.note)
      setModalEditingNote(false)
    } catch (err) {
      setModalNoteError(err instanceof Error ? err.message : t('req.stageNote.saveFailed'))
    } finally {
      setModalSavingNote(false)
    }
  }

  const resolveNoteBadge = (note: StageNoteSnapshot): {
    label: string
    locked: boolean
    manual: boolean
  } => {
    if (note.aiAutoUpdateLocked) {
      return { label: t('req.stageNote.badgeLocked'), locked: true, manual: false }
    }
    const hasUserOwner =
      note.updatedBy === 'user' ||
      Object.values(note.sectionOwners ?? {}).some((owner) => owner === 'user')
    if (hasUserOwner) {
      return { label: t('req.stageNote.badgeManualMixed'), locked: false, manual: true }
    }
    return { label: t('req.stageNote.badgeAiOrganized'), locked: false, manual: false }
  }

  const noteText = stageNote?.markdown?.trim() ?? ''
  const notePreview = useMemo(() => extractStageNotePreview(noteText), [noteText])
  const noteBadge = stageNote ? resolveNoteBadge(stageNote) : null
  const isNoteCompacting = Boolean(stageNoteCompacting || localCompacting)
  const reqStageNoteApi = window.tboat?.requirements
  const canCompactNote = Boolean(onCompactStageNote || typeof reqStageNoteApi?.compactStageNote === 'function')
  const canToggleLock = Boolean(onToggleStageNoteLock || typeof reqStageNoteApi?.setStageNoteLocked === 'function')
  const canRevertNote = Boolean(onRevertStageNote || typeof reqStageNoteApi?.revertStageNote === 'function')
  const localNotes = sortedStages.flatMap(stage => {
    const note = stageNotes.get(stage.id)
    return note?.requirementId === requirement.id && note.markdown.trim() ? [{ stage, note }] : []
  })
  const prd = requirement.prdContent?.trim() ?? ''
  const links = requirement.prdLinks ?? []
  const documentCount = receivedHandoffs.length + localNotes.length + Number(!!(prd || links.length))
  const tabs = [
    { id: 'overview', label: t('req.inspector.overview'), count: 0 },
    { id: 'documents', label: t('req.inspector.documents'), count: documentCount },
    { id: 'collaboration', label: t('req.inspector.collaboration'), count: dispatchedTasks.length }
  ] as const

  const route = (h: StageHandoff) => {
    const from = h.fromStageName || stageById.get(h.fromStageId)?.name || t('req.workbench.upstreamStage')
    const to = h.toStageName || h.toStageIds?.map(id => stageById.get(id)?.name).filter(Boolean).join(' / ')
    return to ? from + ' → ' + to : from
  }

  const selected = reading?.kind === 'handoff'
    ? allHandoffs.find(h => h.id === reading.id) ?? receivedHandoffs.find(h => h.id === reading.id)
    : null
  const selectedNote = reading?.kind === 'note' ? localNotes.find(item => item.stage.id === reading.stageId) : null
  const readTitle = selected ? route(selected) : selectedNote
    ? t('req.inspector.localNote') + ' · ' + selectedNote.stage.name
    : t('req.workbench.prdBarLabel')
  const content = selected?.markdownContent ?? selectedNote?.note.markdown.trim() ?? (reading?.kind === 'prd' ? prd : '')
  const readMeta = selected
    ? [selected.confirmedByDisplayName, 'v' + selected.version, formatDateTime(selected.createdAt)]
    : selectedNote
      ? [
          resolveNoteBadge(selectedNote.note).label,
          'v' + selectedNote.note.revision,
          formatDateTime(selectedNote.note.updatedAt)
        ]
      : [requirement.title]

  const quote = () => {
    const version = selected?.version ?? selectedNote?.note.revision
    const label = '[' + requirement.code + '] ' + readTitle + (version ? ' · v' + version : '')
    const quoted = [label, '', ...content.trim().split(/\r?\n/)].map(line => '> ' + line).join('\n')
    onQuoteToChat(quoted + '\n\n')
    setReading(null)
  }

  const handoffRow = (handoff: StageHandoff, incoming = false) => {
    const kind = resolveHandoffKind(handoff)
    const from = handoff.fromStageName || stageById.get(handoff.fromStageId)?.name || t('req.workbench.upstreamStage')
    const title = incoming ? from : route(handoff)
    return (
      <button
        key={handoff.id}
        type="button"
        onClick={() => setReading({ kind: 'handoff', id: handoff.id })}
        title={t('req.inspector.readDocument')}
        className="group block w-full min-w-0 rounded-lg px-2 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
      >
        <span className="mb-1 flex min-w-0 items-center gap-2">
          <span title={title} className="min-w-0 flex-1 truncate text-body-sm font-medium text-[var(--ink-primary)]">
            {title}
          </span>
          <DispatchKindBadge kind={kind} />
          <DispatchStatusBadge status={handoff.dispatchStatus} reviewDecision={handoff.reviewDecision} />
          <ChevronRight className="size-3.5 shrink-0 text-[var(--ink-muted)] transition-transform group-hover:translate-x-0.5" />
        </span>
        <Excerpt markdown={handoff.markdownContent} />
        <span className="mt-1.5 flex min-w-0 items-center gap-2 text-micro tabular-nums text-[var(--ink-muted)]">
          {handoff.confirmedByDisplayName && <span className="truncate">{handoff.confirmedByDisplayName}</span>}
          <span className="font-mono">v{handoff.version}</span>
          <time className="ml-auto shrink-0" dateTime={handoff.createdAt}>{formatDateTime(handoff.createdAt)}</time>
        </span>
      </button>
    )
  }

  const projectSection = (
    <section className="pb-4">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className={heading}>{t('req.inspector.project')}</h3>
        <button type="button" className={textButton + ' -mr-1.5'} disabled={projectSelectionLocked || rematching || ensuringWorktree}
          onClick={async () => {
            setRematching(true)
            try { await onRematchLocalProject() } finally { setRematching(false) }
          }}>
          <RefreshCw strokeWidth={1.7} className={'size-3 ' + (rematching || ensuringWorktree ? 'animate-spin' : '')} />
          {t('req.workbench.rematchProject')}
        </button>
      </div>
      <div>
        <RequirementProjectPicker projects={localProjects} ids={projectIds} busy={ensuringWorktree || rematching}
          disabled={projectSelectionLocked} onChange={onBindLocalProjects} />
        {projectIds.length === 0 && stageProjectSuggestion && stageProjectSuggestion.stageId === activeStage.id && (
          stageProjectSuggestion.recommendedProjectId ? (() => {
            const suggestedProject = localProjects.find(p => p.id === stageProjectSuggestion.recommendedProjectId)
            const suggestedName = stageProjectSuggestion.recommendedProjectName || suggestedProject?.name || stageProjectSuggestion.recommendedProjectId
            return (
              <div
                data-testid="inspector-project-suggestion"
                className="mt-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-2.5 py-2"
              >
                <div className="flex items-center gap-2">
                  <Sparkles strokeWidth={1.6} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                  <span className="min-w-0 flex-1 truncate text-caption font-medium text-[var(--ink-primary)]" title={suggestedName}>
                    {t('req.projectSuggestion.label', { name: suggestedName })}
                  </span>
                  <button
                    type="button"
                    disabled={projectSelectionLocked || acceptingSuggestion || ensuringWorktree || rematching}
                    onClick={() => void handleAcceptSuggestion(stageProjectSuggestion.recommendedProjectId!)}
                    className="studio-press studio-primary inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-micro font-medium disabled:opacity-45"
                  >
                    {acceptingSuggestion && <Loader2 className="size-3 animate-spin" />}
                    <span>{acceptingSuggestion ? t('req.projectSuggestion.binding') : t('req.projectSuggestion.bindBtn')}</span>
                  </button>
                </div>
                {stageProjectSuggestion.reason && (
                  <p className="mt-1 line-clamp-2 break-words text-micro leading-relaxed text-[var(--ink-muted)]" title={stageProjectSuggestion.reason}>
                    {stageProjectSuggestion.reason}
                  </p>
                )}
              </div>
            )
          })() : stageProjectSuggestion.noLocalRepoReason ? (
            <div
              data-testid="inspector-project-no-match"
              className="mt-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-2.5 py-2"
            >
              <p className="text-micro leading-relaxed break-words text-[var(--ink-secondary)]">
                {stageProjectSuggestion.noLocalRepoReason}
              </p>
              {onOpenAddProject && (
                <button
                  type="button"
                  onClick={onOpenAddProject}
                  className="mt-1.5 inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 text-micro font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <FolderPlus strokeWidth={1.6} className="size-3 text-[var(--ink-secondary)]" />
                  <span>{t('req.projectSuggestion.addProjectBtn')}</span>
                </button>
              )}
            </div>
          ) : null
        )}
        {currentBinding?.matchReason && (
          <p className="mt-0.5 line-clamp-2 break-words text-micro leading-relaxed text-[var(--ink-muted)]" title={currentBinding.matchReason}>
            {currentBinding.matchReason}
          </p>
        )}
        {worktreePath && worktreeBranch && (
          <details key={worktreePath} className="group/worktree mt-1.5 border-t border-[var(--border-hairline)] pt-2">
            <summary className="flex cursor-pointer list-none items-center gap-2 text-caption text-[var(--ink-secondary)]" title={t('req.inspector.viewChanges')}>
              <GitBranch strokeWidth={1.6} className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate font-mono" title={worktreeBranch}>
                {projectIds.length > 1 && primaryProject && primaryProject.name + ' · '}{worktreeBranch}
              </span>
              {wtStatus && (
                <span className="shrink-0 text-micro text-[var(--ink-muted)]">
                  {wtStatus.dirtyCount > 0 ? t('req.worktree.dirtyCount', { count: wtStatus.dirtyCount }) : t('req.worktree.clean')}
                </span>
              )}
              <ChevronDown className="size-3.5 shrink-0 transition-transform group-open/worktree:rotate-180" />
            </summary>
            <div className="mt-2 space-y-2">
              <div className="break-all font-mono text-micro text-[var(--ink-muted)]">{worktreePath}</div>
              {cleanupBlocked && (
                <div className={`border-l-2 border-amber-500 pl-2.5 text-micro ${REQ_TONE_STYLES.warning.text}`}>
                  <div>
                    {t('req.worktree.blockedDirty', { count: cleanupBlocked.dirtyCount })}
                  </div>
                  {cleanupBlocked.dirtyFiles.length > 0 && (
                    <div className="mt-1 max-h-16 overflow-y-auto font-mono opacity-80">
                      {cleanupBlocked.dirtyFiles.slice(0, 6).join(', ')}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={cleaningWt}
                    onClick={() => void handleCleanupWorktree(true)}
                    className="mt-1.5 rounded-md bg-rose-600 px-2 py-0.5 text-micro font-medium text-white hover:opacity-90"
                  >
                    {t('req.worktree.forceCleanup')}
                  </button>
                </div>
              )}

              {cleanupError && (
                <div className={`text-micro ${REQ_TONE_STYLES.danger.text}`}>{cleanupError}</div>
              )}

              <div className="-ml-1.5 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void window.tboat?.workspace?.openInFinder(worktreePath)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <FolderOpen strokeWidth={1.5} className="size-3" />
                  <span>{t('req.worktree.openFinder')}</span>
                </button>
                <button
                  type="button"
                  disabled={cleaningWt}
                  onClick={() => void handleCleanupWorktree(false)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-rose-600 transition-colors hover:bg-rose-500/10 dark:text-rose-400 disabled:opacity-45"
                >
                  {cleaningWt ? (
                    <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                  ) : (
                    <Trash2 strokeWidth={1.5} className="size-3" />
                  )}
                  <span>{t('req.worktree.cleanup')}</span>
                </button>
              </div>
            </div>
          </details>
        )}
      </div>
    </section>
  )

  const progressSection = (
    <section className="border-t border-[var(--border-hairline)] py-4">
      <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
        <h3 className={heading}>{t('req.inspector.progress')}</h3>
        <span className="font-mono text-caption tabular-nums text-[var(--ink-muted)]">{doneCount} / {sortedStages.length}</span>
      </div>
      <ol className="relative -mx-1 space-y-0.5">
        {sortedStages.map((stage, index) => {
          const mine = isStageAssignedToUser(stage, currentUserId)
          const focused = stage.id === activeStage.id
          const pending = mine ? getPendingActionableForStage(
            pendingChangeNotifications, requirement.id, stage.id, currentUserId
          ).length : 0
          const handoffs = allHandoffsByStage.get(stage.id) ?? []
          const expanded = !!expandedStageIds[stage.id]
          const people = stage.assignees?.length ? stage.assignees.map(a => a.displayName)
            : stage.assigneeDisplayName ? [stage.assigneeDisplayName] : []
          const assignee = people.length === 0 ? t('req.board.unassigned')
            : people.length > 1 ? people[0] + ' +' + (people.length - 1) : people[0]
          return (
            <li key={stage.id} aria-current={focused ? 'step' : undefined}>
              <div className={'flex min-w-0 items-center gap-1 rounded-lg px-2 py-2 ' +
                (focused ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]')}>
                <button type="button" disabled={!mine || focused} onClick={() => onFocusOwnStage(stage.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default enabled:hover:text-[var(--accent-ink)]">
                  <span className={'flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-micro ' +
                    (focused ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]')}>
                    {index + 1}
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-body-sm font-medium" title={stage.name}>{stage.name}</span>
                      {pending > 0 && <span className={'studio-meta tabular-nums ' + REQ_TONE_STYLES.warning.text}>{pending}</span>}
                    </span>
                    <span title={people.join(', ')} className="mt-0.5 block truncate text-micro text-[var(--ink-muted)]">
                      {assignee}{mine && ' · ' + t('req.workbench.mineTag')}
                    </span>
                  </span>
                </button>
                {handoffs.length > 0 && (
                  <button type="button" aria-expanded={expanded} onClick={() => toggleStageExpand(stage.id)}
                    className="mr-1 inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                    title={t('req.workbench.handoffCount', { count: handoffs.length })}>
                    <Paperclip strokeWidth={1.6} className="size-3" />{handoffs.length}
                  </button>
                )}
                <StageActionMenu
                  requirement={requirement} stage={stage} currentUserId={currentUserId} busyStageId={busyStageId}
                  onTransitionStage={onTransitionStage} onCompleteStage={onCompleteStage}
                />
              </div>
              {stage.status === 'blocked' && stage.blockedReason && (
                <p className={'mt-1 flex items-start gap-1.5 pl-9 text-caption break-words ' + REQ_TONE_STYLES.danger.text}>
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />{stage.blockedReason}
                </p>
              )}
              {expanded && (
                <div className="my-1 ml-4 divide-y divide-[var(--border-hairline)] border-l border-[var(--border-control)] pl-2">
                  {handoffs.map(h => handoffRow(h))}
                </div>
              )}
            </li>
          )
        })}
      </ol>
      {upstreamReadiness && (
        <div data-testid="inspector-upstream-readiness" className={'mt-2 flex items-center gap-1.5 text-caption ' +
          (upstreamReadiness.blocked ? REQ_TONE_STYLES.danger.text : 'text-[var(--ink-muted)]')}>
          {upstreamReadiness.allReady ? <CheckCircle2 className="size-3.5" /> : <AlertTriangle className="size-3.5" />}
          {upstreamReadiness.allReady ? t('req.inspector.upstreamAllReady') : t('req.inspector.upstreamProgress', { done: upstreamReadiness.done, total: upstreamReadiness.total })}
          {upstreamReadiness.blocked > 0 && ' · ' + t('req.inspector.upstreamBlockedCount', { count: upstreamReadiness.blocked })}
        </div>
      )}
    </section>
  )

  const noteSection = (
    <section data-testid="inspector-stage-note" className="border-t border-[var(--border-hairline)] py-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className={heading}>
          <NotebookPen strokeWidth={1.6} className="size-4 shrink-0 text-[var(--ink-muted)]" />
          <span className="truncate">{t('req.inspector.localNote')}</span>
        </h3>
        {!editingNote && !loadingNote && (
          <div className="-mr-1.5 flex items-center">
            <button type="button" className={textButton} disabled={clearingNote} onClick={handleStartEditNote}>
              <Pencil strokeWidth={1.6} className="size-3" />{noteText ? t('req.handoff.edit') : t('req.inspector.addNote')}
            </button>
            {noteText && (
              <button type="button" className={iconButton} disabled={clearingNote}
                title={t('req.stageNote.clearBtn')} aria-label={t('req.stageNote.clearBtn')} onClick={() => void handleClearStageNote()}>
                {clearingNote ? <Loader2 className="size-3 animate-spin" /> : <Trash2 strokeWidth={1.6} className="size-3.5" />}
              </button>
            )}
          </div>
        )}
      </div>
      {editingNote ? (
        <div className="mt-2 space-y-2">
          <textarea rows={7} value={noteDraft} onChange={e => setNoteDraft(e.target.value)}
            aria-label={t('req.inspector.localNote')} placeholder={t('req.stageNote.placeholder')}
            className="w-full resize-y rounded-xl border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-caption leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none" />
          <div className="flex items-center justify-end gap-2">
            <button type="button" className={textButton} disabled={savingNote}
              onClick={() => { setEditingNote(false); setNoteError(null) }}>{t('common.cancel')}</button>
            <button type="button" disabled={savingNote} onClick={() => void handleSaveStageNote()}
              className="studio-press studio-primary inline-flex h-7 items-center gap-1 rounded-lg px-3 text-caption font-medium disabled:opacity-45">
              {savingNote && <Loader2 className="size-3 animate-spin" />}{t('common.save')}
            </button>
          </div>
        </div>
      ) : loadingNote ? (
        <div className="flex items-center gap-1.5 py-2 text-caption text-[var(--ink-muted)]">
          <Loader2 className="size-3 animate-spin" />{t('req.handoff.sourceStageNoteLoading')}
        </div>
      ) : stageNote && noteText ? (
        <button type="button" onClick={() => setReading({ kind: 'note', stageId: activeStage.id })} title={t('req.inspector.readDocument')}
          className="mt-1.5 block w-full rounded-lg p-1.5 -mx-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]">
          <p className="line-clamp-2 text-caption leading-relaxed break-words text-[var(--ink-secondary)]">
            {notePreview.leadBullet || noteText.slice(0, 140)}
          </p>
          {notePreview.sectionTags.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1">
              {notePreview.sectionTags.map(tag => (
                <span
                  key={tag}
                  title={tag}
                  className="inline-flex max-w-[140px] items-center truncate rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)]"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}
          <span className="mt-2 flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
            {noteBadge?.locked && <Lock strokeWidth={1.7} className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />}
            <span className={noteBadge?.locked ? 'font-medium text-amber-700 dark:text-amber-300' : undefined}>
              {noteBadge?.label ?? t('req.stageNote.badgeAiOrganized')}
            </span>
            <span className="font-mono">v{stageNote.revision}</span>
            <span className="ml-auto tabular-nums">{formatDateTime(stageNote.updatedAt)}</span>
            <ChevronRight className="size-3.5 shrink-0" />
          </span>
        </button>
      ) : stageNote?.aiAutoUpdateLocked ? (
        <div className="mt-1.5 space-y-1.5">
          <p className="flex items-start gap-1.5 text-caption leading-relaxed text-[var(--ink-muted)]">
            <Lock strokeWidth={1.6} className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{t('req.stageNote.lockedEmptyHint')}</span>
          </p>
          {canToggleLock && (
            <button
              type="button"
              disabled={togglingLock}
              onClick={() => void handleToggleStageNoteLockAction(activeStage.id, false)}
              className="studio-action studio-action-sm"
            >
              {togglingLock ? <Loader2 className="size-3 animate-spin" /> : <Unlock strokeWidth={1.6} className="size-3" />}
              <span>{t('req.stageNote.unlockBtn')}</span>
            </button>
          )}
        </div>
      ) : (
        <p className="mt-1 text-caption leading-relaxed text-[var(--ink-muted)]">{t('req.stageNote.emptyHint')}</p>
      )}
      {noteError && <div role="alert" className={'mt-1 text-caption ' + REQ_TONE_STYLES.danger.text}>{noteError}</div>}
    </section>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col text-[var(--ink-primary)]">
      <header className="shrink-0 border-b border-[var(--border-hairline)] px-4 pt-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-caption text-[var(--ink-muted)]">
            <span className="shrink-0 font-mono">{requirement.code}</span>
            <span aria-hidden="true">/</span>
            <span className="truncate font-medium text-[var(--accent-ink)]" title={activeStage.name}>{activeStage.name}</span>
          </div>
          <div className="-mr-1.5 flex items-center gap-0.5">
            <button type="button" className={iconButton} onClick={onOpenInBoard}
              title={t('req.workbench.editInBoard')} aria-label={t('req.inspector.openBoard')}>
              <ArrowUpRight className="size-4" strokeWidth={1.6} />
            </button>
            <button type="button" className={iconButton} onClick={onClose} title={t('common.close')} aria-label={t('common.close')}>
              <X className="size-4" strokeWidth={1.6} />
            </button>
          </div>
        </div>
        <h2 className="mt-1 line-clamp-2 text-body font-semibold leading-snug break-words" title={requirement.title}>
          {requirement.title}
        </h2>
        <nav className="mt-2 flex items-center gap-5" aria-label={t('chat.inspectorTab.requirementTitle')}>
          {tabs.map(item => (
            <button type="button" key={item.id} onClick={() => setTab(item.id)}
              aria-pressed={tab === item.id}
              className="-mb-px inline-flex h-9 min-w-0 items-center gap-1.5 border-b-2 border-transparent text-caption font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] aria-pressed:border-[var(--accent)] aria-pressed:font-semibold aria-pressed:text-[var(--accent-ink)]">
              <span className="truncate">{item.label}</span>
              {item.count > 0 && <span className="font-mono text-micro tabular-nums opacity-80">{item.count}</span>}
            </button>
          ))}
        </nav>
      </header>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pb-4" key={tab}>
        {requirement.canceledAt && (
          <div className="mt-3 text-caption text-[var(--ink-muted)]">
            <div className="flex items-center gap-1.5 font-medium">
              <XCircle className="size-3.5" />{t('req.boardStatus.canceled')}
            </div>
            {requirement.canceledReason && <p className="mt-1 break-words">{requirement.canceledReason}</p>}
          </div>
        )}
        {tab === 'overview' && (
          <div className="pt-3">
            <ReviewRequests requirement={requirement} userId={currentUserId} onReview={onReviewRework} />
            {projectSection}
            {progressSection}
            {noteSection}
            {!!receivedHandoffs.length && (
              <section className="border-t border-[var(--border-hairline)] pt-3.5">
                <button type="button" className={heading + ' w-full text-left'} onClick={() => setTab('documents')}>
                  {t('req.inspector.incoming')}
                  <span className="ml-auto font-mono text-caption font-normal text-[var(--ink-muted)]">{receivedHandoffs.length}</span>
                  <ChevronRight className="size-3.5 text-[var(--ink-muted)]" />
                </button>
                <div className="-mx-2">{handoffRow(receivedHandoffs[0], true)}</div>
              </section>
            )}
          </div>
        )}

        {tab === 'documents' && (
          <>
            <section className="border-b border-[var(--border-hairline)] py-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className={heading}>
                  <FileText strokeWidth={1.6} className="size-4 text-[var(--ink-muted)]" />
                  {t('req.workbench.prdBarLabel')}
                </h3>
                <button type="button" className={textButton + ' -mr-1.5'} onClick={onOpenInBoard} title={t('req.workbench.editInBoard')}>
                  <Pencil strokeWidth={1.6} className="size-3" />{t('req.handoff.edit')}
                </button>
              </div>
              {prd ? (
                <button type="button" onClick={() => setReading({ kind: 'prd' })}
                  className="mt-1 block w-full rounded-md py-2 text-left hover:bg-[var(--bg-hover)]">
                  <Excerpt markdown={prd} />
                  <span className="mt-1.5 inline-flex items-center gap-0.5 text-caption font-medium text-[var(--accent-ink)]">
                    {t('req.inspector.readDocument')}<ChevronRight className="size-3.5" />
                  </span>
                </button>
              ) : !links.length && <p className="mt-1 text-caption text-[var(--ink-muted)]">{t('req.board.noPrdYet')}</p>}
              {links.length > 0 && (
                <div aria-label={t('req.inspector.links')} className="mt-2 space-y-1">
                  {links.map((link, index) => (
                    <button key={link.url + index} type="button" title={link.url}
                      onClick={() => void window.tboat?.app?.openExternal(link.url)}
                      className="flex w-full items-center gap-2 rounded-md py-1 text-left text-caption text-[var(--accent-ink)] hover:underline">
                      <ExternalLink className="size-3.5 shrink-0" /><span className="truncate">{link.title || link.url}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
            {localNotes.length > 0 && (
              <section className="border-b border-[var(--border-hairline)] py-4">
                <h3 className={heading}>
                  <NotebookPen strokeWidth={1.6} className="size-4 text-[var(--ink-muted)]" />
                  {t('req.inspector.localNote')}
                  <span className="font-mono text-caption font-normal text-[var(--ink-muted)]">{localNotes.length}</span>
                </h3>
                <div className="-mx-2 mt-1 divide-y divide-[var(--border-hairline)]">
                  {localNotes.map(({ stage, note }) => (
                    <button key={stage.id} type="button" title={t('req.inspector.readDocument')}
                      onClick={() => setReading({ kind: 'note', stageId: stage.id })}
                      className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2.5 text-left hover:bg-[var(--bg-hover)]">
                      <span className="min-w-0 flex-1 truncate text-body-sm font-medium">{stage.name}</span>
                      <span className="font-mono text-micro text-[var(--ink-muted)]">v{note.revision}</span>
                      <span className="text-micro tabular-nums text-[var(--ink-muted)]">{formatDateTime(note.updatedAt)}</span>
                      <ChevronRight className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                    </button>
                  ))}
                </div>
              </section>
            )}
            <section className="pt-4">
              <h3 className={heading}>
                {t('req.inspector.incoming')}
                <span className="font-mono text-caption font-normal text-[var(--ink-muted)]">{receivedHandoffs.length}</span>
              </h3>
              {receivedHandoffs.length ? (
                <div className="-mx-2 mt-1 divide-y divide-[var(--border-hairline)]">
                  {receivedHandoffs.map(h => handoffRow(h, true))}
                </div>
              ) : <p className="mt-2 text-caption text-[var(--ink-muted)]">{t('req.workbench.noReceivedHandoffs')}</p>}
            </section>
          </>
        )}
        {tab === 'collaboration' && (
          <section className="pt-4">
            <h3 className={heading}>{t('req.dispatch.trackerHeading')}</h3>
            {dispatchedTasks.length ? (
              <div className="-mx-2 mt-1 divide-y divide-[var(--border-hairline)]">
                {dispatchedTasks.map(h => handoffRow(h))}
              </div>
            ) : <p className="mt-2 text-caption text-[var(--ink-muted)]">{t('req.inspector.noActivity')}</p>}
          </section>
        )}
      </div>

      <MotionModal open={!!reading && (reading.kind === 'note' ? !!selectedNote : !!content)} onClose={() => { setModalEditingNote(false); setReading(null) }}
        panelClassName="flex max-h-[85vh] w-full max-w-[760px] flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-[var(--border-hairline)] px-6 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-caption text-[var(--ink-muted)]">
              <span className="font-mono">{requirement.code}</span>
              {selected && <DispatchKindBadge kind={resolveHandoffKind(selected)} />}
              {selected && <DispatchStatusBadge status={selected.dispatchStatus} reviewDecision={selected.reviewDecision} />}
              {selectedNote?.note.aiAutoUpdateLocked && (
                <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-micro font-medium text-amber-700 dark:text-amber-300">
                  <Lock strokeWidth={1.7} className="size-2.5" />
                  {t('req.stageNote.badgeLocked')}
                </span>
              )}
            </div>
            <h3 className="mt-1 text-body font-semibold text-[var(--ink-primary)]">{readTitle}</h3>
            <p className="mt-1 truncate text-caption text-[var(--ink-muted)]">{readMeta.filter(Boolean).join(' · ')}</p>
          </div>
          <button type="button" className={iconButton} onClick={() => { setModalEditingNote(false); setReading(null) }} aria-label={t('common.close')}>
            <X className="size-4" />
          </button>
        </div>
        {selectedNote && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/45 px-6 py-2">
            <button
              type="button"
              disabled={modalSavingNote || isNoteCompacting || revertingNote}
              onClick={() => {
                if (modalEditingNote) {
                  setModalEditingNote(false)
                  setModalNoteError(null)
                } else {
                  setModalNoteDraft(selectedNote.note.markdown)
                  setModalNoteError(null)
                  setModalEditingNote(true)
                }
              }}
              className="studio-action studio-action-sm"
            >
              <Pencil strokeWidth={1.6} className="size-3" />
              <span>{modalEditingNote ? t('common.cancel') : t('req.handoff.edit')}</span>
            </button>
            {canCompactNote && (
              <button
                type="button"
                disabled={isNoteCompacting || modalSavingNote || revertingNote || modalEditingNote}
                onClick={() => void handleCompactStageNoteAction(selectedNote.stage)}
                className="studio-action studio-action-sm"
              >
                {isNoteCompacting ? (
                  <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
                ) : (
                  <Sparkles strokeWidth={1.6} className="size-3 text-[var(--accent-ink)]" />
                )}
                <span>{isNoteCompacting ? t('req.stageNote.compacting') : t('req.stageNote.compactBtn')}</span>
              </button>
            )}
            {canToggleLock && (
              <button
                type="button"
                disabled={togglingLock || isNoteCompacting || modalSavingNote}
                onClick={() => void handleToggleStageNoteLockAction(selectedNote.stage.id, !selectedNote.note.aiAutoUpdateLocked)}
                className="studio-action studio-action-sm"
              >
                {togglingLock ? (
                  <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
                ) : selectedNote.note.aiAutoUpdateLocked ? (
                  <Unlock strokeWidth={1.6} className="size-3" />
                ) : (
                  <Lock strokeWidth={1.6} className="size-3" />
                )}
                <span>
                  {selectedNote.note.aiAutoUpdateLocked ? t('req.stageNote.unlockBtn') : t('req.stageNote.lockBtn')}
                </span>
              </button>
            )}
            {canRevertNote && (
              <button
                type="button"
                disabled={(selectedNote.note.historyCount ?? 0) <= 0 || revertingNote || isNoteCompacting || modalSavingNote || modalEditingNote}
                onClick={() => void handleRevertStageNoteAction(selectedNote.stage.id)}
                className="studio-action studio-action-sm disabled:opacity-40"
              >
                {revertingNote ? (
                  <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
                ) : (
                  <Undo2 strokeWidth={1.6} className="size-3" />
                )}
                <span>{revertingNote ? t('req.stageNote.reverting') : t('req.stageNote.revertBtn')}</span>
              </button>
            )}
          </div>
        )}
        {selectedNote && modalNoteError && (
          <div role="alert" className={`border-b border-[var(--border-hairline)] bg-rose-500/10 px-6 py-2 text-caption ${REQ_TONE_STYLES.danger.text}`}>
            {modalNoteError}
          </div>
        )}
        <article className="min-h-0 flex-1 overflow-auto px-6 py-5">
          {selectedNote && modalEditingNote ? (
            <textarea
              rows={14}
              value={modalNoteDraft}
              onChange={(e) => setModalNoteDraft(e.target.value)}
              aria-label={t('req.inspector.localNote')}
              placeholder={t('req.stageNote.placeholder')}
              className="min-h-[280px] w-full resize-y rounded-xl border border-[var(--border-control)] bg-[var(--bg-card)] px-3.5 py-2.5 font-mono text-caption leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
          ) : (
            <RichMarkdown content={content} />
          )}
          {selected && selected.gitRefs.length > 0 && (
            <div className="mt-5 space-y-1 border-t border-[var(--border-hairline)] pt-3 font-mono text-caption text-[var(--ink-secondary)]">
              {selected.gitRefs.map((ref, index) => (
                <div key={index} className="flex items-center gap-2 break-all">
                  <GitBranch className="size-3.5 shrink-0" />{ref.branch} {ref.commitSha?.slice(0, 8)}
                  {ref.changedFiles?.length ? ' (' + ref.changedFiles.length + ')' : ''}
                </div>
              ))}
            </div>
          )}
        </article>
        <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--border-hairline)] px-6 py-3">
          {selectedNote && modalEditingNote ? (
            <>
              <button
                type="button"
                className={textButton}
                disabled={modalSavingNote}
                onClick={() => {
                  setModalEditingNote(false)
                  setModalNoteError(null)
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={modalSavingNote}
                onClick={() => void handleSaveModalNote(selectedNote.stage)}
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-caption font-medium disabled:opacity-45"
              >
                {modalSavingNote && <Loader2 className="size-3.5 animate-spin" />}
                {t('common.save')}
              </button>
            </>
          ) : (
            <>
              {selected && onLocateInGroupChat && (
                <button type="button" className={textButton} onClick={() => {
                  setReading(null)
                  onLocateInGroupChat(selected.id)
                }}>
                  {t('req.card.locateInGroupChat')}<ArrowUpRight className="size-3.5" />
                </button>
              )}
              <button type="button" className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-caption font-medium" onClick={quote}>
                <CornerDownLeft strokeWidth={1.6} className="size-3.5" />{t('req.workbench.quoteToChat')}
              </button>
            </>
          )}
        </footer>
      </MotionModal>
    </div>
  )
}
