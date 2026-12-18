import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, FileText, Network, X } from 'lucide-react'
import { buildKnowledgeGraph, computeGraphSearchMatches } from './graph-data'
import NetworkMap from './NetworkMap'
import { topicColor } from './theme-palette'
import type { MemoryNetworkProps, NetworkArea, NetworkOverlap } from './types'
import './memory-graph.css'

const countText = (template: string, count: number) => template.replace('{{count}}', String(count))
const pigment = (color: string) => ({ '--topic': color } as React.CSSProperties)
type Selection = NetworkArea | NetworkOverlap
const name = (item: Selection) => 'kind' in item ? item.label : item.a.label + ' ∩ ' + item.b.label

export default function MemoryNetwork({
  memories, searchQuery = '', overlayOpen, onCloseDetail, labels, onSelectMemory
}: MemoryNetworkProps) {
  const menu = useRef<HTMLDivElement>(null)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const [menuOpen, setMenuOpen] = useState(false)
  const [path, setPath] = useState<string[]>([])
  const [tag, setTag] = useState<string>()
  const [hover, setHover] = useState<string>()
  const [query, setQuery] = useState(searchQuery.trim())
  const scopes = useMemo(() => ({
    company: labels.scopeCompany, department: labels.scopeDepartment, project: labels.scopeProject,
    personal: labels.scopePersonal, topic: labels.topicLabel
  }), [labels])
  const model = useMemo(() => buildKnowledgeGraph(memories, {
    scopeLabels: scopes, untaggedLabel: labels.untagged
  }), [memories, scopes, labels.untagged])
  const { network } = model
  const index = useMemo(() => new Map<string, Selection>(network
    ? [...network.areas, ...network.overlaps].map(a => [a.id, a]) : []), [network])
  const focus = index.get(path[path.length - 1])
  const search = useMemo(() => query ? computeGraphSearchMatches(model, query) : undefined, [model, query])
  const matches = search?.matchedMemoryIds
  const select = (target?: Selection) => {
    const trail: string[] = []
    if (target && network) {
      let current: Selection | undefined = target
      while (current && current !== network.root) {
        trail.unshift(current.id)
        const item: Selection = current
        const parents: string[] = 'kind' in item ? item.parents : item.a.parents.filter(id => item.b.parents.includes(id))
        const parent = parents.find(id => path.includes(id)) ?? parents[0]
        current = index.get(parent)
      }
    }
    setPath(trail)
    setHover(undefined)
    setTag(undefined)
    setMenuOpen(false)
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchQuery.trim()), 180)
    return () => window.clearTimeout(timer)
  }, [searchQuery])
  useEffect(() => {
    if (!matches || !network) {
      select()
      return
    }
    // Keep all results in view, including matches across several projects.
    const primary = index.get('topic:' + search.primaryFocusTagId)
    const containsAll = (area: Selection) => area.memoryIds.filter(id => matches.has(id)).length === matches.size
    const target = primary && containsAll(primary) ? primary
      : network.areas.filter(containsAll).sort((a, b) => a.r - b.r)[0]
    select(matches.size ? target : undefined)
  }, [query, matches])
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setDark(root.classList.contains('dark')))
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (overlayOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      if (!onCloseDetail && !menuOpen && !focus) return
      e.preventDefault()
      if (onCloseDetail) onCloseDetail()
      else if (menuOpen) setMenuOpen(false)
      else if (tag) setTag(undefined)
      else select(index.get(path[path.length - 2]))
    }
    const closeMenu = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    if (menuOpen) window.addEventListener('pointerdown', closeMenu)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', closeMenu)
    }
  })

  if (!network) {
    return <div className="mg-empty"><Network size={32} strokeWidth={1.25} />
      <strong>{labels.emptyTitle}</strong><span>{labels.emptyDesc}</span>
    </div>
  }

  const { root, points, areas, overlaps } = network
  const focusColor = topicColor(focus ? 'kind' in focus ? focus.color : 4 : -1, dark)
  const directory = areas.filter(a => a !== root && (!matches || a.memoryIds.some(id => matches.has(id))))
  const total = matches?.size ?? model.totalMemories
  const subset = new Set(focus?.memoryIds)
  const entries = points.filter(p => subset.has(p.summary.id))
    .sort((a, b) => (b.summary.updatedAt ?? '').localeCompare(a.summary.updatedAt ?? ''))
  const visible = entries.filter(p => (!tag || p.summary.tags.some(t => t.toLowerCase() === tag.toLowerCase())) && (!matches || matches.has(p.summary.id)))
  const tags = focus && !('kind' in focus) ? focus.terms : [...new Set(entries.flatMap(p => p.summary.tags))]
  const related = overlaps.filter(l => l.a === focus || l.b === focus)
  const hit = tag ? new Set(visible.map(p => p.summary.id)) : matches
  const showDepartments = areas.some(a => a.kind === 'department')
  const showProjects = areas.some(a => a.kind === 'project')

  return (
    <div className="mg-stage" data-focused={!!focus} style={pigment(focusColor)}>
      <div className="mg-area">
        <NetworkMap network={network} focus={focus} labels={labels} dark={dark} highlight={hit}
          activeId={hover} onSelect={select} onMemory={onSelectMemory}
          onTag={value => setTag(value === tag ? undefined : value)} />
        <div className="mg-nav">
          {focus ? <>
            <button type="button" className="mg-back" onClick={() => select()}>
              <ArrowLeft size={14} />{labels.backToOverview}
            </button>
            {path.map(id => {
              const item = index.get(id)
              if (!item) return null
              return <React.Fragment key={id}>
                <ChevronRight size={12} />
                {item === focus ? <b>{name(item)}</b> :
                  <button type="button" className="mg-crumb" onClick={() => select(item)}>{name(item)}</button>}
              </React.Fragment>
            })}
          </> : (
            <div ref={menu} className="mg-directory">
              <button type="button" className="mg-toggle" onClick={() => setMenuOpen(v => !v)}
                disabled={!directory.length} aria-expanded={menuOpen}>
                <Network size={15} />
                {directory.length ? countText(labels.clustersCount, directory.filter(a => a.kind === 'topic').length) : labels.noResults}
                {!!directory.length && <ChevronDown size={13} />}
              </button>
              {!!total && <span>{countText(labels.memoriesCount, total)}</span>}
              {menuOpen && (
                <div className="mg-menu">
                  {directory.map(a => (
                    <button key={a.id} type="button" style={pigment(topicColor(a.color, dark))}
                      onMouseEnter={() => setHover(a.id)} onMouseLeave={() => setHover(undefined)}
                      onClick={() => select(a)}>
                      <i /><strong>{a.label}</strong>
                      <span>{a.kind === 'topic' ? a.parents.map(id => name(index.get(id)!)).join(' · ') : scopes[a.kind]}</span>
                      <small>{a.memoryIds.length}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {!focus && <div className="mg-key">
          {showDepartments && <span><i className="mg-dept" />{labels.scopeDepartment}</span>}
          {showProjects && <span><i className="mg-project" />{labels.scopeProject}</span>}
          {!showProjects && <span><i className="mg-project" />{labels.topicLabel}</span>}
          {overlaps.some(l => l.r > 0) && <span><i className="mg-shared" />{labels.sharedTopics}</span>}
          <span><i />{labels.memoryLabel}</span>
        </div>}
        {!focus && <div className="mg-hint">{labels.hint}</div>}
      </div>
      {focus && <aside className="mg-inspector" key={focus.id}>
        <header>
          <div>
            <span><i />{'kind' in focus ? scopes[focus.kind] : labels.sharedTopics}</span>
            <strong title={name(focus)}>{name(focus)}</strong>
          </div>
          <button type="button" title={labels.close} aria-label={labels.close} onClick={() => select()}>
            <X size={16} />
          </button>
        </header>
        {!!tags.length && <div className="mg-tags">
          {tags.map(value => <button type="button" key={value} aria-pressed={tag === value}
            title={value} onClick={() => setTag(tag === value ? undefined : value)}>#{value}</button>)}
        </div>}
        {!!related.length && <div className="mg-related">
          <span>{labels.related}</span>
          {related.map(l => {
            const other = l.a === focus ? l.b : l.a
            return <button key={l.id} type="button" onClick={() => select(l)} title={name(l)}
              onMouseEnter={() => setHover(l.id)} onMouseLeave={() => setHover(undefined)}>
              <i style={pigment(topicColor(4, dark))} />{other.label}
            </button>
          })}
        </div>}
        {!('kind' in focus) && <div className="mg-related">
          {[focus.a, focus.b].map(area => <button key={area.id} type="button" onClick={() => select(area)}>
            <i style={pigment(topicColor(area.color, dark))} />{area.label}<ChevronRight size={12} />
          </button>)}
        </div>}
        <div className="mg-total">
          <span>{visible.length ? countText(labels.memoriesCount, visible.length) : labels.noResults}</span>
          {tag && <button type="button" onClick={() => setTag(undefined)}>{labels.allSummariesTitle}</button>}
        </div>
        <div className="mg-entries" key={tag}>
          {visible.map(({ summary }) => {
            const Icon = summary.hasConflict ? AlertTriangle : FileText
            const sources = 'a' in focus ? [focus.a, focus.b].filter(a => a.memoryIds.includes(summary.id)) : []
            return <button type="button" key={summary.id} title={labels.openDetail} data-active={summary.id === hover}
              onMouseEnter={() => setHover(summary.id)} onMouseLeave={() => setHover(undefined)}
              onClick={() => onSelectMemory(summary.id)}>
              <Icon className={summary.hasConflict ? 'mg-conflict' : ''} size={14} />
              <span>{summary.title || summary.summary}
                {sources.length === 1 && <small>{sources[0].label}</small>}
                {summary.title && summary.title !== summary.summary && <small>{summary.summary}</small>}
              </span>
              <ChevronRight size={13} />
            </button>
          })}
        </div>
      </aside>}
    </div>
  )
}
