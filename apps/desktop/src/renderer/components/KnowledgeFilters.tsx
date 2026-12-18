import type { KnowledgeCatalog } from '@tboat/protocol'
import { useI18n } from '../i18n'

interface KnowledgeFiltersProps {
  catalog?: KnowledgeCatalog | null
  departmentId: string
  domain: string
  onChange: (departmentId: string, domain: string) => void
}

// Show only departments and business terms from the employee's own catalog.
// The regular domain search also covers free-form labels outside the catalog.
export function KnowledgeFilters({ catalog, departmentId, domain, onChange }: KnowledgeFiltersProps) {
  const { t } = useI18n()
  if (!catalog) return null
  const { departments, domains } = catalog
  const applies = (term: KnowledgeCatalog['domains'][number], id: string) =>
    !id || !term.departmentIds.length || term.departmentIds.includes(id)
  const choices = domains.filter(term => applies(term, departmentId))
  const selected = domains.find(term => term.name === domain)
  const chip = 'max-w-[200px] truncate rounded-full px-2.5 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:font-medium aria-pressed:text-[var(--accent-ink)]'
  if (!departments.length && !choices.length) return null
  return (
    <div className="flex max-h-24 flex-wrap items-center gap-x-4 gap-y-1 overflow-y-auto">
      {!!departments.length && (
        <div role="group" aria-label={t('memories.scope.department')} className="flex flex-wrap items-center gap-1">
          <span className="me-1 text-caption text-[var(--ink-muted)]">{t('memories.scope.department')}</span>
          {departments.map(({ id, name }) => (
            <button key={id} type="button" className={chip} title={name} aria-pressed={id === departmentId}
              onClick={() => {
                const next = id === departmentId ? '' : id
                onChange(next, selected && !applies(selected, next) ? '' : domain)
              }}>
              {name}
            </button>
          ))}
        </div>
      )}
      {!!choices.length && (
        <div role="group" aria-label={t('knowledge.domain')} className="flex flex-wrap items-center gap-1">
          <span className="me-1 text-caption text-[var(--ink-muted)]">{t('knowledge.domain')}</span>
          {choices.map(({ id, name }) => (
            <button key={id} type="button" className={chip} title={name} aria-pressed={name === domain}
              onClick={() => onChange(departmentId, name === domain ? '' : name)}>
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
