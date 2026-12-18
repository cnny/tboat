import React, { useRef, useState } from 'react'
import { Check, FolderGit2, Loader2, Plus, X } from 'lucide-react'
import type { Project } from '../../shared/types'
import { useI18n } from '../i18n'
import { PortalPopover } from './Motion'

interface Props {
  projects: Project[]
  ids: string[]
  disabled?: boolean
  onChange: (ids: string[]) => void
}

export function ProjectChoices({ projects, ids, disabled, onChange }: Props) {
  const { locale } = useI18n()
  const zh = locale.startsWith('zh')
  const available = projects.filter(p => !p.archived)
  return (
    <div className="max-h-60 space-y-0.5 overflow-y-auto">
      {!available.length && <p className="px-2.5 py-3 text-caption text-[var(--ink-muted)]">
        {zh ? '暂无可选项目' : 'No projects available'}
      </p>}
      {available.map(project => {
        const checked = ids.includes(project.id)
        return (
          <button key={project.id} type="button" role="checkbox" aria-checked={checked}
            title={project.folderPath || project.name} disabled={disabled}
            onClick={() => onChange(checked ? ids.filter(id => id !== project.id) : [...ids, project.id])}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] aria-checked:bg-[var(--bg-active)] aria-checked:text-[var(--accent-ink)] disabled:opacity-60">
            <FolderGit2 strokeWidth={1.65} className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{project.name}</span>
              {project.folderPath && <span dir="rtl" className="mt-0.5 block truncate text-left font-mono text-micro text-[var(--ink-muted)]">
                <bdi dir="ltr">{project.folderPath}</bdi>
              </span>}
            </span>
            {checked && <Check strokeWidth={2} className="size-3.5 shrink-0" />}
          </button>
        )
      })}
    </div>
  )
}

export function RequirementProjectPicker({ busy, ...props }: Props & { busy?: boolean }) {
  const { ids, projects, onChange, disabled } = props
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const selected = ids.flatMap(id => projects.find(p => p.id === id && !p.archived) ?? [])
  const label = selected.length ? (zh ? '添加项目' : 'Add project') : t('composer.project.select')
  return (
    <div className="min-w-0">
      {selected.map((project, index) => (
        <div key={project.id} className="group/project flex h-8 min-w-0 items-center gap-2 text-caption" title={project.folderPath || project.name}>
          <FolderGit2 strokeWidth={1.65} className="size-3.5 shrink-0 text-[var(--ink-secondary)]" />
          <span className="truncate font-medium text-[var(--ink-primary)]">{project.name}</span>
          {index === 0 && selected.length > 1 && <span className="shrink-0 text-micro text-[var(--ink-muted)]">{zh ? '主项目' : 'Primary'}</span>}
          {!disabled && <button type="button" disabled={busy}
            title={(zh ? '卸载 ' : 'Unmount ') + project.name} aria-label={(zh ? '卸载 ' : 'Unmount ') + project.name}
            className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            onClick={() => onChange(ids.filter(id => id !== project.id))}><X className="size-3.5" /></button>}
        </div>
      ))}
      {disabled && !selected.length && <span className="text-caption text-[var(--ink-muted)]">{t('req.workbench.noProjectBoundShort')}</span>}
      {!disabled && <button type="button" ref={anchor} disabled={busy} aria-expanded={open}
        className="studio-action -ml-1.5 h-7 gap-1 px-1.5 text-caption" onClick={() => setOpen(!open)}>
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}{label}
      </button>}
      <PortalPopover open={open && !disabled} anchorRef={anchor} onClose={() => setOpen(false)}
        side="bottom" align="left" sideOffset={4} className="w-[284px] rounded-xl p-1">
        <ProjectChoices {...props} disabled={disabled || busy} />
      </PortalPopover>
    </div>
  )
}
