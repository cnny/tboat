import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Maximize, Minus, Plus } from 'lucide-react'
import { topicColor } from './theme-palette'
import type { Circle, KnowledgeNetwork, MemoryNetworkLabels, NetworkArea, NetworkOverlap } from './types'

type Selection = NetworkArea | NetworkOverlap
type XY = Pick<Circle, 'x' | 'y'>
interface Props {
  network: KnowledgeNetwork
  focus?: Selection
  labels: MemoryNetworkLabels
  dark: boolean
  highlight?: Set<string>
  activeId?: string
  onSelect: (target?: Selection) => void
  onMemory: (id: string) => void
  onTag: (tag: string) => void
}

function frame(area: Selection): Circle {
  if ('kind' in area) return area
  const { a, b } = area
  const r = area.r > 0
    ? Math.max(area.r * 1.7, Math.min(a.r, b.r) * 1.08)
    : Math.hypot(a.x - b.x, a.y - b.y) / 2 + Math.max(a.r, b.r)
  return { x: area.x, y: area.y, r }
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
const inside = (p: XY, c: Circle) => Math.hypot(p.x - c.x, p.y - c.y) <= c.r

export default function NetworkMap({ network, labels, dark, focus, activeId, highlight, onSelect, onMemory, onTag }: Props) {
  const { root, areas, points, overlaps } = network
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{ start: XY; camera: Circle; moved: boolean } | null>(null)
  const animation = useRef(0)
  const [size, setSize] = useState({ width: 1, height: 1 })
  const [view, setView] = useState<Circle>(root)
  const [hover, setHover] = useState<{ id: string; x: number; y: number; text: string }>()
  const { width, height } = size
  const radius = Math.max(1, Math.min(width - 36, height - (height < 380 ? 54 : 84)) / 2)
  const scale = radius / view.r
  const X = (x: number) => width / 2 + (x - view.x) * scale
  const Y = (y: number) => height / 2 + (y - view.y) * scale
  const world = (x: number, y: number) => ({ x: view.x + (x - width / 2) / scale, y: view.y + (y - height / 2) / scale })
  const byId = useMemo(() => new Map(areas.map(a => [a.id, a])), [areas])
  const topicByTag = useMemo(() => new Map(areas.flatMap(a =>
    (a.tags ?? []).map(tag => [tag, a] as const))), [areas])
  const layer = (a: NetworkArea) => a.kind === 'topic' ? 3 : a.kind === 'project' ? 2 : a.kind === 'department' ? 1 : 0
  const ordered = useMemo(() => [...areas].sort((a, b) => layer(a) - layer(b) || b.r - a.r), [areas])
  const color = (a: NetworkArea) => topicColor(a.color, dark)
  const gold = topicColor(4, dark)
  const companyInk = dark ? '#afc5e4' : '#506582'
  const isActive = (id: string) => hover?.id === id || activeId === id
  const selected = focus ? new Set(focus.memoryIds) : undefined
  const shown = (id: string) => (!highlight || highlight.has(id)) && (!selected || selected.has(id))
  const inView = (x: number, y: number, r = 16) => x > -r && x < width + r && y > -r && y < height + r
  const camera = useRef(view)
  camera.current = view

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => setSize({ width: contentRect.width, height: contentRect.height }))
    observer.observe(svg.current!)
    return () => observer.disconnect()
  }, [])

  function moveTo(target: Circle) {
    cancelAnimationFrame(animation.current)
    setHover(undefined)
    const from = camera.current
    if (from === target || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setView(target)
      return
    }
    const start = performance.now()
    const tick = (now: number) => {
      const t = clamp((now - start) / 320, 0, 1)
      const k = 1 - (1 - t) ** 3
      setView({
        x: from.x + (target.x - from.x) * k, y: from.y + (target.y - from.y) * k,
        r: from.r + (target.r - from.r) * k
      })
      if (t < 1) animation.current = requestAnimationFrame(tick)
    }
    animation.current = requestAnimationFrame(tick)
  }
  useLayoutEffect(() => {
    moveTo(frame(focus ?? root))
    return () => cancelAnimationFrame(animation.current)
  }, [focus, root])

  const minRadius = Math.min(root.r / 8, ...areas.map(a => a.r * .38))
  function zoom(amount: number, x = width / 2, y = height / 2) {
    cancelAnimationFrame(animation.current)
    setHover(undefined)
    setView(prev => {
      const r = clamp(prev.r * amount, minRadius, root.r * 1.65)
      return {
        x: prev.x + (x - width / 2) * (prev.r - r) / radius,
        y: prev.y + (y - height / 2) * (prev.r - r) / radius, r
      }
    })
  }
  useEffect(() => {
    const node = svg.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = node.getBoundingClientRect()
      zoom(Math.exp(clamp(e.deltaY * (e.ctrlKey ? .012 : .002), -.5, .5)), e.clientX - rect.left, e.clientY - rect.top)
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => node.removeEventListener('wheel', wheel)
  }, [radius, root.r, minRadius])

  const visible = ordered.filter(a => {
    if (!inView(X(a.x), Y(a.y), a.r * scale)) return false
    if (a.kind !== 'topic') return true
    const parent = byId.get(a.parents[0])!
    return parent === root || focus === a || focus === parent || (parent.r * scale > 138 &&
      (!focus || a.memoryIds.some(shown)))
  })
  const visibleIds = new Set(visible.map(a => a.id))
  const topicColors = new Map<string, string>()
  let index = 0
  for (const a of visible) {
    if (a.kind !== 'topic') continue
    const parent = byId.get(a.parents[0])!
    const expanded = parent.kind === 'project' && (parent.r * scale > 138 || focus === parent || a === focus)
    topicColors.set(a.id, expanded && a.color !== -1 ? topicColor(index++, dark) : color(a))
  }
  const inkFor = (a: NetworkArea) => topicColors.get(a.id) ?? color(a)
  const lenses = overlaps.filter(l => l.r > .05 && visibleIds.has(l.a.id) && visibleIds.has(l.b.id))
  const areaAt = (p: XY) => {
    const area = [...visible].reverse().find(a => inside(p, a))
    const lens = lenses.find(l => (l.a === area || l.b === area) && inside(p, l.a) && inside(p, l.b))
    return lens ?? area
  }
  function pick(e: React.PointerEvent<SVGSVGElement>) {
    const { left, top } = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - left
    const y = e.clientY - top
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<SVGElement>('[data-memory],[data-zone],[data-lens],[data-tag]')
    if (el?.dataset.tag) return { id: el.dataset.tag, text: '#' + el.dataset.tag, x, y, tag: el.dataset.tag }
    const id = el?.dataset.memory
    if (id) {
      const memory = points.find(p => p.summary.id === id)!
      return { id, text: memory.summary.title || memory.summary.summary, x, y, memory }
    }
    const area = el?.dataset.zone ? byId.get(el.dataset.zone)
      : el?.dataset.lens ? overlaps.find(l => l.id === el.dataset.lens) : areaAt(world(x, y))
    if (!area || area === root) return
    const text = 'kind' in area ? area.label : area.a.label + ' ∩ ' + area.b.label
    return { id: area.id, text: text + ' · ' + area.memoryIds.length, x, y, area }
  }

  // Reserve label space by hierarchy and size, independent of render order.
  const reserved: Array<{ x: number; y: number; w: number; h: number }> = []
  function caption(a: NetworkArea) {
    const r = a.r * scale
    const top = a === root
    const topic = a.kind === 'topic'
    const x = X(a.x)
    const titleY = Y(a.y) - r * (top ? .88 : r > 100 ? .82 : topic ? .9 : .72)
    const inPair = focus && 'a' in focus && (a === focus.a || a === focus.b)
    const y = inPair ? Math.max(titleY, 64) : titleY
    if (focus && !a.memoryIds.some(id => selected!.has(id))) return null
    if (y < 44 || !inView(x, y, 0) || (!top && r < (topic ? 21 : 22))) return null
    const size = top ? 15 : r > 88 ? 13 : r > 42 ? 12 : 11
    const full = a.label
    const limit = Math.max(5, Math.floor(r * 1.45 / size))
    const chars = Array.from(full)
    const text = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : full
    const count = r > 65 && !top && !topic
    const w = size * Array.from(text).length / 2 + (count ? 15 : 3)
    if (reserved.some(b => Math.abs(b.x - x) < b.w + w && Math.abs(b.y - y) < b.h + size * .62)) return null
    reserved.push({ x, y, w, h: size * .62 })
    return (
      <text key={a.id} data-zone={a.id} x={x} y={y} fill={top ? companyInk : inkFor(a)}
        fontSize={size} fontWeight={topic ? 520 : 630} className="mg-label">
        {text}{count && <tspan dx="5" fontSize="10" fontWeight="500">{a.memoryIds.length}</tspan>}
      </text>
    )
  }
  const captions = visible.map(caption)
  const dots = points.filter(p => inView(X(p.x), Y(p.y)) && (!selected || selected.has(p.summary.id)))
  // A line needs a visible tag shared by at least two memories in this view.
  const visibleMemories = new Set(dots.filter(p => shown(p.summary.id)).map(p => p.summary.id))
  const sharedTags = new Set([...topicByTag.keys()].filter(tag =>
    scale >= 1.5 && !tag.isUntagged && inView(X(tag.position.x), Y(tag.position.y), 0) &&
    tag.memoryIds.filter(id => visibleMemories.has(id)).length >= 2
  ))
  const edges = dots.map(p => {
    const hot = isActive(p.summary.id)
    const attached = p.tags.filter(t => sharedTags.has(t))
    if (hot) return { p, hot, tags: attached }
    // Show an actual attachment on each side of a shared memory, even
    // when its two most frequent tags both live in the same topic.
    const local = attached.filter(t => p.topics.includes(topicByTag.get(t)!.id))
    const tags = p.topics.length === 1 ? local.slice(0, 2)
      : p.topics.flatMap(id => local.filter(t => topicByTag.get(t)!.id === id).slice(0, 1))
    return { p, hot, tags }
  }).filter(edge => edge.tags.length > 0)
  const hubs = new Set(edges.flatMap(e => e.tags))
  const tools = [
    { label: labels.zoomOut, Icon: Minus, click: () => zoom(1.35) },
    { label: labels.resetView, Icon: Maximize, click: () => moveTo(frame(focus ?? root)) },
    { label: labels.zoomIn, Icon: Plus, click: () => zoom(1 / 1.35) }
  ]

  return <>
    <svg ref={svg} className="mg-map" data-hover={!!hover} aria-label={labels.hint}
      onPointerDown={e => {
        if (e.button !== 0) return
        cancelAnimationFrame(animation.current)
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { start: { x: e.clientX, y: e.clientY }, camera: view, moved: false }
      }}
      onPointerMove={e => {
        const d = drag.current
        if (!d) {
          setHover(pick(e))
          return
        }
        const dx = e.clientX - d.start.x
        const dy = e.clientY - d.start.y
        if (!d.moved && Math.hypot(dx, dy) < 4) return
        d.moved = true
        setHover(undefined)
        setView({ x: d.camera.x - dx / scale, y: d.camera.y - dy / scale, r: d.camera.r })
      }}
      onPointerLeave={() => setHover(undefined)}
      onLostPointerCapture={() => { drag.current = null }}
      onPointerUp={e => {
        const d = drag.current
        drag.current = null
        if (!d || d.moved) return
        const hit = pick(e)
        setHover(undefined)
        if (hit?.tag) onTag(hit.tag)
        else if (hit?.memory) onMemory(hit.id)
        else if (hit?.area === focus) moveTo(frame(focus ?? root))
        else onSelect(hit?.area)
      }}>
      {visible.map(a => {
        const top = a === root
        const dept = a.kind === 'department'
        const topic = a.kind === 'topic'
        const ink = top ? companyInk : inkFor(a)
        const cx = X(a.x), cy = Y(a.y), r = a.r * scale
        const active = isActive(a.id) || a === focus
        return (
          <g key={a.id} opacity={top || active || a.memoryIds.some(shown) ? 1 : .3}>
            <circle cx={cx} cy={cy} r={r} stroke={ink} strokeDasharray={dept ? '5 4' : undefined}
              strokeWidth={active ? 2 : top ? 1.55 : 1.2} strokeOpacity={active ? 1 : topic ? .36 : .72}
              fill={ink} fillOpacity={active ? .13 : top ? .04 : dept ? .07 : topic ? .055 : .105} />
            {top && <circle cx={cx} cy={cy} r={r * .982} fill="none" stroke={ink} strokeOpacity=".2" />}
          </g>
        )
      })}
      <g pointerEvents="none">
        {edges.map(({ p, hot, tags }) => {
          const area = byId.get(p.topics[0])!
          const ink = p.topics.length > 1 ? gold : inkFor(area)
          return <path key={p.summary.id} fill="none" stroke={ink} strokeWidth={hot ? 1.6 : .9}
            opacity={hot ? .85 : !shown(p.summary.id) ? .045 : .29}
            d={tags.map(t => 'M' + X(p.x) + ',' + Y(p.y) + 'L' + X(t.position.x) + ',' + Y(t.position.y)).join('')} />
        })}
      </g>
      {Array.from(hubs, tag => {
        const { x, y } = tag.position
        const ink = inkFor(topicByTag.get(tag)!)
        const r = clamp(tag.radius * scale * .42, 1, 4)
        return <circle key={tag.id} cx={X(x)} cy={Y(y)} r={isActive(tag.tag) ? r + 2 : r} fill="var(--bg-canvas)"
          opacity={tag.memoryIds.some(shown) ? .88 : .18} stroke={ink} strokeWidth={1.35}
          data-tag={focus ? tag.tag : undefined} pointerEvents={focus ? 'auto' : 'none'} />
      })}
      {dots.map(p => {
        const { id, hasConflict } = p.summary
        const area = byId.get(p.topics[0])!
        const hot = isActive(id)
        const shared = p.topics.length > 1
        const active = shown(id)
        const r = clamp(scale * .96, 1.7, 5) + (shared ? 1 : 0) + (hot ? 2 : 0)
        const ink = shared ? gold : inkFor(area)
        return (
          <g key={id} data-memory={active ? id : undefined} pointerEvents={active ? 'auto' : 'none'}
            opacity={hot ? 1 : active ? .93 : .14} transform={'translate(' + X(p.x) + ' ' + Y(p.y) + ')'}>
            {(hot || shared || hasConflict || (highlight && active)) &&
              <circle r={r + 2.7} stroke={hasConflict ? '#d07434' : ink} fill="var(--bg-canvas)" strokeWidth={hot ? 2 : 1.25} />}
            <circle r={r} fill={ink} />
            {active && <circle r={Math.max(focus ? 5 : 2.5, r)} fill="transparent" />}
          </g>
        )
      })}
      {lenses.map(l => {
        if (l.a.kind === 'topic' && l.memoryIds.some(id => l.a.memoryIds.includes(id) && l.b.memoryIds.includes(id))) return null
        const y = l.a.kind === 'department' && l.r * scale > 28 ? l.y - l.r * .9 : l.y
        return (
          <g key={l.id} data-lens={l.id} transform={'translate(' + X(l.x) + ' ' + Y(y) + ')'}
            opacity={l.memoryIds.some(shown) ? 1 : .3}>
            <circle r={isActive(l.id) ? 8 : 6} fill="var(--bg-canvas)" stroke={gold} strokeWidth="1.4" />
            <circle r="3.2" fill={gold} />
            <circle r="8" fill="transparent" />
          </g>
        )
      })}
      {captions}
    </svg>
    {hover && <div className="mg-tooltip" style={{ left: clamp(hover.x, 110, width - 110), top: hover.y > 55 ? hover.y - 44 : hover.y + 15 }}>
      {hover.text}
    </div>}
    <div className="mg-tools">
      {tools.map(({ label, Icon, click }) => (
        <button key={label} type="button" aria-label={label} title={label} onClick={click}><Icon size={15} /></button>
      ))}
    </div>
  </>
}
