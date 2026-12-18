import { agentName } from '@tboat/protocol'
import { agentEnabled, configuredAgents } from '../../shared/agents'
import type { EnabledAgents } from '../../shared/types'
import React, { useEffect, useMemo, useState } from 'react'
import {
  Archive,
  ArrowRightLeft,
  BarChart3,
  BookOpen,
  Briefcase,
  Code2,
  Folder,
  Layers,
  Loader2,
  Megaphone,
  Pin,
  Rocket,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import type {
  AgentKind,
  AgentModelCatalog,
  CreateProjectInput,
  PermissionMode,
  Project,
  ReasoningEffort,
  UpdateProjectPatch
} from '../../shared/types'
import {
  EFFORT_META,
  PERMISSION_MODE_META,
  PERMISSION_MODE_ORDER,
  PROJECT_COLORS,
  PROJECT_ICONS
} from '../lib/utils'
import { useI18n } from '../i18n'
import { StudioSelect, StudioSwitch } from './StudioControls'
import { MotionModal } from './Motion'

export function renderProjectIcon(iconId: string, className = 'size-3.5'): React.JSX.Element {
  switch (iconId) {
    case 'briefcase':
      return <Briefcase strokeWidth={1.5} className={className} />
    case 'sparkles':
      return <Sparkles strokeWidth={1.5} className={className} />
    case 'book':
      return <BookOpen strokeWidth={1.5} className={className} />
    case 'code':
      return <Code2 strokeWidth={1.5} className={className} />
    case 'chart':
      return <BarChart3 strokeWidth={1.5} className={className} />
    case 'megaphone':
      return <Megaphone strokeWidth={1.5} className={className} />
    case 'layers':
      return <Layers strokeWidth={1.5} className={className} />
    case 'rocket':
      return <Rocket strokeWidth={1.5} className={className} />
    default:
      return <Folder strokeWidth={1.5} className={className} />
  }
}

interface ProjectModalProps {
  open: boolean
  project: Project | null
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  enabledAgents?: EnabledAgents
  defaultAgentType: AgentKind
  defaultPermissionMode: PermissionMode
  onClose: () => void
  onCreate: (input: CreateProjectInput) => Promise<void>
  onUpdate: (id: string, patch: UpdateProjectPatch) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onMoveToEnterprise?: (id: string) => Promise<void>
}

export function ProjectModal({
  open,
  project,
  modelCatalog,
  enabledAgents,
  defaultAgentType,
  defaultPermissionMode,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onMoveToEnterprise
}: ProjectModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isEdit = Boolean(project)

  const [name, setName] = useState('')
  const [folderPath, setFolderPath] = useState<string | null>(null)
  const [icon, setIcon] = useState('folder')
  const [color, setColor] = useState<string>(PROJECT_COLORS[0].id)
  const [instructions, setInstructions] = useState('')
  const [agentType, setAgentType] = useState<AgentKind>(defaultAgentType)
  const [modelId, setModelId] = useState<string>('')
  const [effort, setEffort] = useState<ReasoningEffort | ''>('')
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(defaultPermissionMode)
  const [pinned, setPinned] = useState(false)
  const [worktreeCopyFilesText, setWorktreeCopyFilesText] = useState('')
  const [worktreeSetupCommand, setWorktreeSetupCommand] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    if (!open) return
    setConfirmDelete(false)
    if (project) {
      setName(project.name)
      setFolderPath(project.folderPath)
      setIcon(project.icon || 'folder')
      setColor(project.color || PROJECT_COLORS[0].id)
      setInstructions(project.instructions || '')
      setAgentType(project.defaultAgentType || defaultAgentType)
      setModelId(project.defaultModelId || '')
      setEffort(project.defaultReasoningEffort || '')
      setPermissionMode(project.defaultPermissionMode || defaultPermissionMode)
      setPinned(Boolean(project.pinned))
      setWorktreeCopyFilesText((project.worktreeSetup?.copyFiles || []).join(', '))
      setWorktreeSetupCommand(project.worktreeSetup?.setupCommand || '')
    } else {
      setName('')
      setFolderPath(null)
      setIcon('folder')
      setColor(PROJECT_COLORS[0].id)
      setInstructions('')
      setAgentType(defaultAgentType)
      setModelId('')
      setEffort('')
      setPermissionMode(defaultPermissionMode)
      setPinned(false)
      setWorktreeCopyFilesText('')
      setWorktreeSetupCommand('')
    }
  }, [open, project, defaultAgentType, defaultPermissionMode])

  const agentModels = useMemo(
    () => modelCatalog[agentType]?.models || [],
    [modelCatalog, agentType]
  )

  const selectedModel = useMemo(
    () =>
      agentModels.find((m) => m.id === modelId) ||
      agentModels.find((m) => m.isDefault) ||
      agentModels[0] ||
      null,
    [agentModels, modelId]
  )

  const handlePickFolder = async () => {
    const res = await window.tboat?.workspace.pickFolder()
    if (res && !res.canceled && res.path) {
      setFolderPath(res.path)
      if (!name.trim() && res.name) {
        setName(res.name)
      }
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    try {
      const copyFiles = worktreeCopyFilesText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      const setupCmd = worktreeSetupCommand.trim() || null
      const worktreeSetup =
        copyFiles.length > 0 || setupCmd ? { copyFiles, setupCommand: setupCmd } : undefined

      const payload = {
        name: name.trim(),
        folderPath,
        icon,
        color,
        instructions: instructions.trim(),
        worktreeSetup: worktreeSetup ?? (project ? null : undefined),
        defaultAgentType: agentType,
        defaultModelId: modelId || null,
        defaultReasoningEffort: (effort || null) as ReasoningEffort | null,
        defaultPermissionMode: permissionMode,
        pinned
      }
      if (project) {
        await onUpdate(project.id, payload)
      } else {
        await onCreate({ ...payload, worktreeSetup })
      }
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      variant="dialog"
      panelClassName="studio-popover flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
          <div className="flex items-center gap-2.5">
            <span
              className="flex size-6 items-center justify-center rounded-md text-white"
              style={{ backgroundColor: color }}
            >
              {renderProjectIcon(icon, 'size-4')}
            </span>
            <div>
              <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
                {isEdit ? t('projectModal.titleEdit') : t('projectModal.titleCreate')}
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Name + Folder */}
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('projectModal.nameLabel')}
              </label>
              <input
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('projectModal.namePlaceholder')}
                className="w-full rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('projectModal.folderLabel')}
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handlePickFolder()}
                  className="flex flex-1 items-center gap-2 truncate rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-left text-body-sm text-[var(--ink-secondary)] hover:border-[var(--border-strong)]"
                >
                  <Folder strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                  <span className="truncate">
                    {folderPath || t('projectModal.folderPlaceholder')}
                  </span>
                </button>
                {folderPath && (
                  <button
                    type="button"
                    onClick={() => setFolderPath(null)}
                    className="studio-action studio-action-icon size-8"
                    title={t('projectModal.removeFolderTitle')}
                  >
                    <X strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Icon & Color */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('projectModal.iconLabel')}
              </label>
              <div className="flex flex-wrap gap-1.5">
                {PROJECT_ICONS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    onClick={() => setIcon(item.id)}
                    className={`studio-press flex size-8 items-center justify-center rounded-lg border ${
                      icon === item.id
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {renderProjectIcon(item.id, 'size-3.5')}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('projectModal.colorLabel')}
              </label>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {PROJECT_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    title={c.label}
                    onClick={() => setColor(c.id)}
                    className={`size-6 rounded-full transition-[box-shadow,opacity] duration-150 ${
                      color === c.id ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--bg-elevated)]' : 'opacity-80 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: c.id }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Project Instructions */}
          <div>
            <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
              {t('projectModal.instructionsLabel')}
            </label>
            <textarea
              rows={4}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={t('projectModal.instructionsPlaceholder')}
              className="w-full resize-none rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-body-sm leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
            <p className="mt-1 text-micro text-[var(--ink-muted)]">
              {t('projectModal.instructionsHint')}
            </p>
          </div>

          {/* Defaults */}
          <div className="space-y-3 border-t border-[var(--border-hairline)] pt-4">
            <div className="text-caption font-semibold text-[var(--ink-primary)]">
              {t('projectModal.defaultsHeading')}
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                  {t('projectModal.defaultAgentLabel')}
                </label>
                <StudioSelect
                  className="w-full"
                  align="left"
                  value={agentType}
                  options={configuredAgents(enabledAgents).map(value => ({
                    value,
                    label: !agentEnabled(enabledAgents, value)
                      ? t('projectModal.agentDisabled', { agent: agentName(value) }) : agentName(value),
                    disabled: !agentEnabled(enabledAgents, value)
                  }))}
                  onChange={(v) => {
                    setAgentType(v as AgentKind)
                    setModelId('')
                    setEffort('')
                  }}
                />
              </div>
              <div>
                <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                  {t('projectModal.defaultModelLabel')}
                </label>
                <StudioSelect
                  className="w-full"
                  align="left"
                  value={modelId}
                  options={[
                    { value: '', label: t('projectModal.followGlobalDefault') },
                    ...agentModels.map((m) => ({ value: m.id, label: m.displayName }))
                  ]}
                  onChange={(v) => {
                    setModelId(v)
                    setEffort('')
                  }}
                />
              </div>
              <div>
                <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                  {t('projectModal.defaultEffortLabel')}
                </label>
                <StudioSelect
                  className="w-full"
                  align="left"
                  value={effort}
                  disabled={!selectedModel || selectedModel.efforts.length === 0}
                  options={[
                    { value: '', label: t('projectModal.followModelDefault') },
                    ...(selectedModel?.efforts || []).map((ef) => ({
                      value: ef,
                      label: EFFORT_META[ef]?.label || ef
                    }))
                  ]}
                  onChange={(v) => setEffort(v as ReasoningEffort | '')}
                />
              </div>
              <div>
                <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                  {t('projectModal.defaultPermissionLabel')}
                </label>
                <StudioSelect
                  className="w-full"
                  align="left"
                  value={permissionMode}
                  options={PERMISSION_MODE_ORDER.map((mode) => ({
                    value: mode,
                    label: PERMISSION_MODE_META[mode].label,
                    description: PERMISSION_MODE_META[mode].description
                  }))}
                  onChange={(v) => setPermissionMode(v as PermissionMode)}
                />
              </div>
            </div>
          </div>

          {/* Worktree Automation Setup */}
          <div className="space-y-2.5 border-t border-[var(--border-hairline)] pt-4">
            <div className="text-caption font-medium text-[var(--ink-primary)]">
              {t('projectModal.worktreeHeading')}
            </div>
            <div>
              <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                {t('projectModal.worktreeCopyFilesLabel')}
              </label>
              <input
                value={worktreeCopyFilesText}
                onChange={(e) => setWorktreeCopyFilesText(e.target.value)}
                placeholder=".env, .env.local"
                className="w-full rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-micro text-[var(--ink-muted)]">
                {t('projectModal.worktreeSetupCmdLabel')}
              </label>
              <input
                value={worktreeSetupCommand}
                onChange={(e) => setWorktreeSetupCommand(e.target.value)}
                placeholder="npm ci"
                className="w-full rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>
            <p className="text-micro text-[var(--ink-muted)]">
              {t('projectModal.worktreeHint')}
            </p>
          </div>

          {/* Pin toggle + Edit Danger actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="inline-flex items-center gap-2 text-caption text-[var(--ink-primary)]">
              <StudioSwitch
                checked={pinned}
                onChange={setPinned}
                ariaLabel={t('projectModal.pinInSidebar')}
              />
              <Pin strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
              <span>{t('projectModal.pinInSidebar')}</span>
            </div>

            {project && (
              <div className="flex flex-wrap items-center gap-2">
                {onMoveToEnterprise && (
                  <button
                    type="button"
                    onClick={async () => {
                      await onMoveToEnterprise(project.id)
                      onClose()
                    }}
                    className="studio-action"
                  >
                    <ArrowRightLeft strokeWidth={1.5} className="size-3.5" />
                    {t('space.moveToEnterprise')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    await onUpdate(project.id, { archived: !project.archived })
                    onClose()
                  }}
                  className="studio-action"
                >
                  <Archive strokeWidth={1.5} className="size-3.5" />
                  {project.archived ? t('projectModal.unarchive') : t('projectModal.archive')}
                </button>
                {confirmDelete ? (
                  <button
                    type="button"
                    onClick={async () => {
                      await onDelete(project.id)
                      onClose()
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-caption font-medium text-white hover:opacity-90"
                  >
                    {t('projectModal.confirmDelete')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="studio-action studio-action-danger"
                  >
                    <Trash2 strokeWidth={1.5} className="size-3.5" />
                    {t('projectModal.delete')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="studio-press inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {t('projectModal.cancel')}
          </button>
          <button
            type="submit"
            disabled={saving || !name.trim()}
            className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
          >
            {saving && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
            {isEdit ? t('projectModal.saveSettings') : t('projectModal.createProject')}
          </button>
        </div>
      </form>
    </MotionModal>
  )
}
