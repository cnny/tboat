import { Select } from './Select'
import { tr, joinNames, number } from './i18n'
import { useId, useState, type FormEvent } from 'react'
import type { KnowledgeCatalog, Project } from '@tboat/protocol'
import { ArrowRight, Plus, Search, X } from 'lucide-react'
import { api, useAdmin, useData, useMutation } from './api'
import { Loading, Empty, ErrorMessage, Modal } from './ui'
import './catalog.css'

type Kind = 'domain' | 'tag'
type Term = KnowledgeCatalog['domains'][number] | KnowledgeCatalog['tags'][number]
type Coverage = NonNullable<KnowledgeCatalog['coverage']>
const names = () => ({ domain: tr('domain'), tag: tr('tags') })

export function useCatalog() {
  const { teamId } = useAdmin()
  return useData<KnowledgeCatalog>('/knowledge/catalog?teamId=' + teamId + '&manage=1')
}

function parseValues(values: string[]) {
  return [
    ...new Set(
      values
        .flatMap((v) => v.split(/[,，、\n]/))
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ]
}

export function termValues(form: FormData, field: string) {
  return parseValues(form.getAll(field).map(String))
}

export function TermsInput({
  field,
  label,
  initial = [],
  options = [],
  placeholder,
}: {
  field: string
  label: string
  initial?: string[]
  options?: Term[]
  placeholder?: string
}) {
  const id = useId()
  const [terms, setTerms] = useState(initial)
  const [value, setValue] = useState('')
  function commit(text: string) {
    if (text.trim()) setTerms(parseValues([...terms, text]))
    setValue('')
  }
  return (
    <div className="term-field">
      <label htmlFor={id}>{label}</label>
      <div className="term-entry">
        {terms.map((t) => (
          <span className="badge" key={t}>
            <input type="hidden" name={field} value={t} />
            {t}
            <button
              type="button"
              className="quiet"
              aria-label={tr('remove') + ' · ' + t}
              onClick={() => setTerms(terms.filter((name) => name !== t))}
            >
              <X size={13} />
            </button>
          </span>
        ))}
        <Select
          name={field}
          value={value}
          aria-label={label}
          options={options
            .filter((t) => !terms.includes(t.name))
            .map((t) => ({
              value: t.name,
              label: t.name,
              description: joinNames(t.aliases),
            }))}
          editable={{ id, placeholder: placeholder || tr('termHint'), commit }}
          onChange={setValue}
        />
      </div>
    </div>
  )
}

function CoverageCard({ kind, stats }: { kind: 'memories' | 'skills'; stats: Coverage['memories'] }) {
  const remaining = stats.total - stats.classified
  const progress = stats.total ? Math.round((stats.classified * 100) / stats.total) : 0
  return (
    <section className="panel term-coverage">
      <div className="toolbar">
        <h3>{kind === 'skills' ? tr('publishedSkills') : tr('activeMemories')}</h3>
        <a href={'#' + kind + '?unclassified=1'}>
          {tr('unclassified')} {number(remaining)}
          <ArrowRight size={14} />
        </a>
      </div>
      <div className="row">
        <strong>{stats.total ? number(progress / 100, { style: 'percent' }) : '—'}</strong>
        <span className="muted">
          {tr('classified')} · {number(stats.classified)} / {number(stats.total)}
        </span>
      </div>
      <progress
        aria-label={kind === 'skills' ? tr('publishedSkills') : tr('activeMemories')}
        value={stats.classified}
        max={stats.total || 1}
      />
    </section>
  )
}

function CoveragePanel({ coverage }: { coverage: Coverage }) {
  const s = coverage.skills
  return (
    <div className="term-coverage-grid">
      <CoverageCard kind="memories" stats={coverage.memories} />
      <CoverageCard kind="skills" stats={s} />
      <section className="panel term-events">
        <h3>{tr('skillUsage')}</h3>
        <dl>
          {[
            [tr('reads'), s.reads],
            [tr('applied'), s.applied],
            [tr('success'), s.succeeded],
            [tr('corrections'), s.corrected],
          ].map(([label, count]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{count.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  )
}

function Assignment({
  name,
  title,
  items,
  selected = [],
}: {
  name: string
  title: string
  items: { id: string; name: string }[]
  selected?: string[]
}) {
  return (
    <fieldset className="term-assignment wide">
      <legend>{title}</legend>
      {items.length === 0 ? (
        <span className="muted">
          {title} · {tr('empty')}
        </span>
      ) : (
        items.map((item) => (
          <label className="check" key={item.id}>
            <input type="checkbox" name={name} value={item.id} defaultChecked={selected.includes(item.id)} />
            {item.name}
          </label>
        ))
      )}
    </fieldset>
  )
}

function TermEditor({
  kind,
  item,
  candidate,
  catalog,
  projects,
  saved,
}: {
  kind: Kind
  item?: Term
  candidate?: string
  catalog: KnowledgeCatalog
  projects: Project[]
  saved: () => void
}) {
  const { teamId } = useAdmin()
  const mutation = useMutation()
  const domain = item && 'projectIds' in item ? item : undefined
  const [name, setName] = useState(item?.name ?? candidate ?? '')
  const aliases = item && candidate ? [...item.aliases, candidate] : item?.aliases
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const body = {
      kind,
      name: name.trim(),
      aliases: termValues(form, 'aliases'),
      ...(kind === 'domain' && {
        departmentIds: form.getAll('departments'),
        projectIds: form.getAll('projects'),
      }),
    }
    const path = '/knowledge/terms' + (item ? '/' + item.id : '') + '?teamId=' + teamId
    if (await mutation.run(() => api(path, item ? 'PATCH' : 'POST', body), tr('saved'))) saved()
  }
  return (
    <form className="form-grid" onSubmit={submit}>
      <label className="wide">
        {names()[kind]}
        <input
          value={name}
          required
          maxLength={kind === 'domain' ? 80 : 50}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {item && name.trim() !== item.name && (
        <span className="wide muted">{tr('keepAlias', { name: item.name })}</span>
      )}
      <div className="wide">
        <TermsInput field="aliases" label={tr('synonyms')} initial={aliases} />
      </div>
      {kind === 'domain' && (
        <>
          <Assignment
            title={tr('linkDept')}
            name="departments"
            items={catalog.departments}
            selected={domain?.departmentIds}
          />
          <Assignment
            title={tr('linkProject')}
            name="projects"
            items={projects}
            selected={domain?.projectIds}
          />
          <small className="wide">{tr('accessHint')}</small>
        </>
      )}
      <div className="wide">
        <ErrorMessage error={mutation.error} />
      </div>
      <button className="primary wide" disabled={!name.trim() || mutation.pending}>
        {tr('save')}{' '}
      </button>
    </form>
  )
}

export function Catalog() {
  const { teamId } = useAdmin()
  const catalog = useCatalog()
  const projects = useData<{ projects: Project[] }>('/teams/' + teamId + '/projects')
  const [kind, setKind] = useState<Kind>('domain')
  const [search, setSearch] = useState('')
  const [editor, setEditor] = useState<{ item?: Term; candidate?: string } | null>(null)
  const mutation = useMutation()
  async function remove(item: Term) {
    if (!confirm(tr('deleteTerm', { name: item.name }))) return
    if (
      await mutation.run(
        () => api('/knowledge/terms/' + item.id + '?teamId=' + teamId, 'DELETE'),
        tr('deleted'),
      )
    )
      catalog.reload()
  }
  if (catalog.error || projects.error) return <ErrorMessage error={catalog.error || projects.error} />
  if (!catalog.data || !projects.data) return <Loading />
  const data = catalog.data
  const terms: Term[] = kind === 'domain' ? data.domains : data.tags
  const matches = (label: string) => label.toLowerCase().includes(search.trim().toLowerCase())
  const rows = terms.filter((t) => [t.name, ...t.aliases].some(matches))
  const candidates = data.discovered?.[kind === 'domain' ? 'domains' : 'tags'].filter(matches) ?? []
  const departmentNames = new Map(data.departments.map((d) => [d.id, d.name]))
  const projectNames = new Map(projects.data.projects.map((p) => [p.id, p.name]))
  return (
    <div className="stack">
      {data.coverage && <CoveragePanel coverage={data.coverage} />}
      <div className="toolbar">
        <div className="row">
          <div className="term-switch" role="group" aria-label={tr('kind')}>
            {(['domain', 'tag'] as const).map((type) => (
              <button
                key={type}
                aria-pressed={kind === type}
                onClick={() => {
                  setKind(type)
                  setSearch('')
                }}
              >
                {names()[type]} · {type === 'domain' ? data.domains.length : data.tags.length}
              </button>
            ))}
          </div>
          <label className="find">
            <Search size={16} />
            <input
              type="search"
              aria-label={tr('searchTerms')}
              placeholder={tr('searchTerms')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
        </div>
        <button className="primary" onClick={() => setEditor({})}>
          <Plus size={16} />
          {kind === 'tag' ? tr('newTag') : tr('newDomain')}
        </button>
      </div>
      {candidates.length > 0 && (
        <section className="row term-discovered">
          <strong>{tr('discovered')}</strong>
          {candidates.map((candidate) => (
            <button key={candidate} onClick={() => setEditor({ candidate })}>
              <Plus size={14} />
              {candidate}
            </button>
          ))}
        </section>
      )}
      <ErrorMessage error={mutation.error} />
      {!rows.length ? (
        !candidates.length && <Empty text={search ? tr('noResults') : tr('empty')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{names()[kind]}</th>
                <th>{tr('synonyms')}</th>
                {kind === 'domain' && (
                  <>
                    <th>{tr('linkDept')}</th>
                    <th>{tr('linkProject')}</th>
                  </>
                )}
                <th>{tr('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((term) => (
                <tr key={term.id}>
                  <td>
                    <strong>{term.name}</strong>
                  </td>
                  <td data-label={tr('synonyms')}>
                    {term.aliases.length ? (
                      <div className="row">
                        {term.aliases.map((a) => (
                          <span className="badge" key={a}>
                            {a}
                          </span>
                        ))}
                      </div>
                    ) : (
                      '—'
                    )}
                  </td>
                  {'projectIds' in term && (
                    <>
                      <td data-label={tr('linkDept')}>
                        {joinNames(
                          term.departmentIds.map((id) => departmentNames.get(id) || tr('unknown')),
                        ) || '—'}
                      </td>
                      <td data-label={tr('linkProject')}>
                        {joinNames(term.projectIds.map((id) => projectNames.get(id) || tr('unknown'))) || '—'}
                      </td>
                    </>
                  )}
                  <td>
                    <div className="row">
                      <button onClick={() => setEditor({ item: term })}>{tr('edit')}</button>
                      <button className="danger" onClick={() => remove(term)} disabled={mutation.pending}>
                        {tr('delete')}{' '}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editor && (
        <Modal
          title={
            (editor.candidate ? tr('add') : editor.item ? tr('edit') : tr('create')) + ' · ' + names()[kind]
          }
          onClose={() => setEditor(null)}
        >
          <div className="stack">
            {editor.candidate && terms.length > 0 && (
              <label>
                {tr('addAs')}{' '}
                <Select
                  value={editor.item?.id ?? ''}
                  onChange={(next) => setEditor({ ...editor, item: terms.find((t) => t.id === next) })}
                  options={[
                    { value: '', label: kind === 'tag' ? tr('newTag') : tr('newDomain') },
                    ...terms.map((t) => ({ value: t.id, label: tr('aliasOf', { name: t.name }) })),
                  ]}
                />
              </label>
            )}
            <TermEditor
              key={editor.item?.id}
              kind={kind}
              item={editor.item}
              candidate={editor.candidate}
              catalog={data}
              projects={projects.data.projects}
              saved={() => {
                setEditor(null)
                setSearch('')
                catalog.reload()
              }}
            />
          </div>
        </Modal>
      )}
    </div>
  )
}
