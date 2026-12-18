import { packEnclose, packSiblings } from 'd3-hierarchy'
import type {
  Circle, GraphCluster, GraphMemoryInput, GraphScope, GraphTagNode,
  KnowledgeNetwork, NetworkArea, NetworkOverlap, NetworkPoint
} from './types'

// Move descendants together. A shared project has a single physical
// position even when multiple departments contain it.
interface Group {
  r: number
  areas: NetworkArea[]
}

const unique = (ids: string[]) => [...new Set(ids)]
const distance = (a: Circle, b: Circle) => Math.hypot(b.x - a.x, b.y - a.y)
const translate = (areas: NetworkArea[], x: number, y: number) => {
  for (const area of areas) {
    area.x += x
    area.y += y
  }
}

function center(groups: Group[], circles: Circle[]): Group {
  const areas = groups.flatMap(group => group.areas)
  const bounds = packEnclose(circles)
  translate(areas, -bounds.x, -bounds.y)
  return { r: bounds.r, areas }
}

export function layoutNetwork(
  clusters: GraphCluster[],
  tags: GraphTagNode[],
  memories: Map<string, GraphMemoryInput>,
  labels: Record<GraphScope, string>,
  iterations: number
): KnowledgeNetwork {
  const points = new Map<string, NetworkPoint>()
  const areas = new Map<string, NetworkArea>()
  const overlaps: NetworkOverlap[] = []
  const children = new Map<string, Group[]>()
  const add = (id: string, kind: NetworkArea['kind'], label: string, parents: string[] = []) => {
    const area: NetworkArea = { id, kind, label, parents, color: -1, memoryIds: [], x: 0, y: 0, r: 0 }
    areas.set(id, area)
    children.set(id, [])
    return area
  }
  for (const tag of tags) {
    for (const summary of tag.summaries) {
      const point: NetworkPoint = points.get(summary.id) ?? { summary, x: 0, y: 0, topics: [], tags: [] }
      point.tags.push(tag)
      points.set(summary.id, point)
    }
  }

  // Compare siblings only. Matching terms explain proximity, never ownership.
  const byTerm = new Map<NetworkArea, Map<string, string[]>>()
  function termsFor(area: NetworkArea) {
    if (!byTerm.has(area)) {
      const terms = new Map<string, string[]>()
      for (const id of area.memoryIds) {
        for (const tag of points.get(id)!.summary.tags) {
          const key = tag.toLowerCase()
          if (!terms.has(key)) terms.set(key, [])
          terms.get(key)!.push(id)
        }
      }
      byTerm.set(area, terms)
    }
    return byTerm.get(area)!
  }

  function relate(a: NetworkArea, b: NetworkArea) {
    if (a.kind !== b.kind || !a.parents.some(id => b.parents.includes(id))) return 0
    const left = termsFor(a)
    const right = termsFor(b)
    const terms = [...left.keys()].filter(term => right.has(term))
    const common = a.memoryIds.filter(id => b.memoryIds.includes(id))
    if (!terms.length && !common.length) return 0
    const memoryIds = common.length ? common : unique(terms.flatMap(t => [...left.get(t)!, ...right.get(t)!]))
    const display = new Set(memoryIds.flatMap(id => points.get(id)!.summary.tags))
    overlaps.push({
      id: JSON.stringify([a.id, b.id]), a, b, memoryIds, x: 0, y: 0, r: 0,
      terms: [...display].filter(t => terms.includes(t.toLowerCase()))
    })
    const fraction = memoryIds.length / (a.memoryIds.length + b.memoryIds.length - common.length)
    return common.length ? .46 + .34 * fraction : .12 + .26 * fraction
  }

  // Start with a compact deterministic packing. Pull related pairs together
  // in proportion to their shared content, keeping other circles apart.
  function pack(groups: Group[]): Group {
    if (!groups.length) return { r: 0, areas: [] }
    if (groups.length === 1) return groups[0]
    const items = packSiblings(groups.map(group => ({ group, r: group.r + .65 })))
    const links = items.flatMap((a, i) => items.slice(i + 1).map(b => {
      const left = a.group.areas[0]
      const right = b.group.areas[0]
      const strength = left.r === a.group.r && right.r === b.group.r ? relate(left, right) : 0
      const target = strength ? left.r + right.r - Math.min(left.r, right.r) * strength : a.r + b.r
      return { a, b, target, strength }
    }))
    if (links.some(l => l.strength)) {
      for (let k = 0; k < iterations; k++) {
        for (const { a, b, target, strength } of links) {
          const d = distance(a, b)
          if (!d || (d >= target && (!strength || k >= iterations * .72))) continue
          const step = (d - target) / (2 * d) * (d < target ? 1 : strength * .22)
          const dx = (b.x - a.x) * step
          const dy = (b.y - a.y) * step
          a.x += dx
          a.y += dy
          b.x -= dx
          b.y -= dy
        }
      }
    }
    for (const item of items) translate(item.group.areas, item.x, item.y)
    return center(groups, items)
  }

  // Keep scope-wide knowledge in the free space outside child scopes.
  // A topic that shares memories with another moves together with it.
  function fillMargin(parent: NetworkArea, topics: Group[], occupied: Circle[]) {
    if (!topics.length) return []
    const groups: Group[] = []
    const remaining = new Set(topics)
    while (remaining.size) {
      const component: Group[] = []
      const ids = new Set<string>()
      for (let n = -1; n !== remaining.size;) {
        n = remaining.size
        for (const topic of remaining) {
          const members = topic.areas[0].memoryIds
          if (ids.size && !members.some(id => ids.has(id))) continue
          members.forEach(id => ids.add(id))
          remaining.delete(topic)
          component.push(topic)
        }
      }
      groups.push(pack(component))
    }
    const placed: Circle[] = []
    for (const group of groups.sort((a, b) => b.r - a.r)) {
      const r = group.r
      let best: Circle | undefined
      let score = -Infinity
      while (score < 0) {
        const title = { x: parent.x, y: parent.y - parent.r * .85, r: parent.r * .18 }
        const obstacles = [title, ...occupied, ...placed]
        const radius = parent.r * .91 - r
        for (let i = 0; i < 64; i++) {
          const angle = (i + 16) * Math.PI / 32
          const pos = { x: parent.x + radius * Math.cos(angle), y: parent.y + radius * Math.sin(angle), r }
          const gap = Math.min(...obstacles.map(a => distance(a, pos) - a.r - r))
          if (gap > score) {
            score = gap
            best = pos
          }
        }
        if (score < 0) parent.r += Math.max(r * .35, parent.r * .05)
      }
      placed.push(best!)
      translate(group.areas, best!.x, best!.y)
    }
    return topics.flatMap(g => g.areas)
  }

  function split(area: NetworkArea) {
    const all = children.get(area.id)!
    const core = all.filter(g => g.areas[0].kind !== 'topic')
    const topics = core.length ? all.filter(g => g.areas[0].kind === 'topic') : []
    return { core: pack(core.length ? core : all), topics }
  }

  function wrap(area: NetworkArea) {
    const { core, topics } = split(area)
    area.r = core.r * (area.kind === 'company' || area.kind === 'personal' ? 1.14 : 1.21) + 1.5
    const occupied = core.areas.filter(a => a.parents.includes(area.id))
    const around = fillMargin(area, topics, occupied)
    const contents = [...core.areas, ...around]
    area.memoryIds = unique(contents.flatMap(a => a.memoryIds))
    return { r: area.r, areas: [area, ...contents] }
  }

  const company = add('company', 'company', labels.company)
  const personal = add('personal', 'personal', labels.personal)
  const departments = new Map<string, NetworkArea>()
  const department = (id: string, name: string) => {
    if (!departments.has(id)) {
      const area = add(id, 'department', name, [company.id])
      area.color = departments.size
      departments.set(id, area)
    }
    return departments.get(id)!
  }
  for (const cluster of clusters) {
    if (cluster.scope === 'department') department(cluster.id, cluster.label)
  }
  const projects: NetworkArea[] = []
  for (const cluster of clusters) {
    if (cluster.scope !== 'project') continue
    const parents = new Set<string>()
    for (const id of unique(cluster.topics.flatMap(t => t.memoryIds))) {
      const m = memories.get(id)!
      if (m.departmentId && m.departmentName) parents.add(department('department:' + m.departmentId, m.departmentName).id)
      for (const d of m.projectDepartments ?? []) parents.add(department('department:' + d.id, d.name).id)
    }
    const project = add(cluster.id, 'project', cluster.label, parents.size ? [...parents] : [company.id])
    project.color = parents.size > 1 ? 4 : parents.size ? areas.get(project.parents[0])!.color : projects.length
    projects.push(project)
  }

  for (const cluster of clusters) {
    const parent = areas.get(cluster.id)!
    const topics = cluster.topics.map((t, i) => {
      const area = add('topic:' + t.id, 'topic', t.label, [parent.id])
      const neutral = t.tags[0]?.isUntagged || (parent === company && (projects.length || departments.size))
      area.color = neutral ? -1 : parent.color < 0 ? i : parent.color
      area.tags = t.tags
      area.memoryIds = t.memoryIds
      for (const id of t.memoryIds) points.get(id)!.topics.push(area.id)
      return area
    })
    cluster.topics.forEach((topic, i) => {
      const area = topics[i]
      const singles = area.memoryIds.map(id => points.get(id)!).filter(p => p.topics.length === 1)
      const discs = packSiblings([
        ...topic.tags.map(t => ({ target: t.position, r: t.radius + .6 })),
        ...singles.map(p => ({ target: p, r: 1.65 }))
      ])
      const origin = topic.tags.length === 1 ? discs[0] : packEnclose(discs)
      let extent = 0
      for (const disc of discs) {
        disc.target.x = disc.x - origin.x
        disc.target.y = disc.y - origin.y
        extent = Math.max(extent, distance(disc, origin) + disc.r)
      }
      area.r = Math.max(8, extent * 1.43, 4.4 * Math.sqrt(area.memoryIds.length))
      children.get(parent.id)!.push({ r: area.r, areas: [area] })
    })
  }

  const shared: Group[] = []
  for (const project of projects) {
    const group = wrap(project)
    if (project.parents.length > 1) shared.push(group)
    else children.get(project.parents[0])!.unshift(group)
  }

  // A shared project belongs inside every linked department. Pack its
  // connected departments together and enclose their actual children.
  const top = children.get(company.id)!
  const pending = new Set(shared)
  for (const dept of departments.values()) {
    if (!shared.some(g => g.areas[0].parents.includes(dept.id))) top.unshift(wrap(dept))
  }
  while (pending.size) {
    const joint: Group[] = []
    const ids = new Set<string>()
    let changed = true
    while (changed) {
      changed = false
      for (const group of pending) {
        const parents = group.areas[0].parents
        if (ids.size && !parents.some(id => ids.has(id))) continue
        parents.forEach(id => ids.add(id))
        pending.delete(group)
        joint.push(group)
        changed = true
      }
    }
    const middle = pack(joint)
    const members = [...ids].map(id => departments.get(id)!)
    const sections = members.map(split)
    const parts = sections.map(s => s.core)
    const maxRadius = Math.max(...parts.map(p => p.r))
    members.forEach((dept, i) => {
      const part = parts[i]
      const angle = Math.PI + i * 2 * Math.PI / members.length
      const offset = Math.max(middle.r * 1.7, middle.r + part.r + 1, (maxRadius + 1) / Math.sin(Math.PI / members.length))
      const x = Math.cos(angle) * offset
      const y = Math.sin(angle) * offset
      translate(part.areas, x, y)
      const projects = joint.map(g => g.areas[0]).filter(a => a.parents.includes(dept.id))
      const boundary = packEnclose([...projects, { x, y, r: part.r }])
      dept.x = boundary.x
      dept.y = boundary.y
      dept.r = boundary.r * 1.16 + 2
    })
    members.forEach((dept, i) => {
      const projects = joint.map(g => g.areas[0]).filter(a => a.parents.includes(dept.id))
      const content = parts[i].areas
      // Keep department-only topics away from the shared project lens.
      const obstacles = [...projects, ...members.filter(d => d !== dept), ...content.filter(a => a.parents.includes(dept.id))]
      const around = fillMargin(dept, sections[i].topics, obstacles)
      parts[i] = { r: parts[i].r, areas: [...content, ...around] }
      dept.memoryIds = unique([...projects, ...parts[i].areas].flatMap(a => a.memoryIds))
    })
    members.forEach((a, i) => members.slice(i + 1).forEach(b => relate(a, b)))
    top.unshift(center([{ areas: members, r: 0 }, middle, ...parts], members))
  }
  const roots = [company, personal].filter(a => children.get(a.id)!.length).map(wrap)
  const root = roots[0].areas[0]
  if (roots.length > 1) pack(roots)

  for (const { topics } of clusters) {
    for (const topic of topics) {
      const area = areas.get('topic:' + topic.id)!
      for (const tag of topic.tags) {
        tag.position.x += area.x
        tag.position.y += area.y
      }
    }
  }
  for (const link of overlaps) {
    const { a, b } = link
    const d = distance(a, b)
    link.r = Math.max(0, Math.min(a.r, b.r, (a.r + b.r - d) / 2))
    const t = d ? Math.min(1, Math.max(0, (a.r - b.r + d) / (2 * d))) : .5
    link.x = a.x + t * (b.x - a.x)
    link.y = a.y + t * (b.y - a.y)
  }

  // Draw each memory once. Multiple memberships use the shared lens;
  // when there are more than two, project towards the remaining circles.
  const sharedCounts = new Map<string, number>()
  for (const point of points.values()) {
    const [first, second] = point.topics
    const a = areas.get(first)!
    if (!second) {
      point.x += a.x
      point.y += a.y
      continue
    }
    const link = overlaps.find(l => (l.a.id === first && l.b.id === second) || (l.b.id === first && l.a.id === second))!
    const i = sharedCounts.get(link.id) ?? 0
    sharedCounts.set(link.id, i + 1)
    const radius = link.r * .88 * Math.sqrt(i / link.memoryIds.length)
    point.x = link.x + radius * Math.cos(i * 2.4)
    point.y = link.y + radius * Math.sin(i * 2.4)
    for (const id of point.topics.slice(2)) {
      const other = areas.get(id)!
      const d = Math.hypot(point.x - other.x, point.y - other.y)
      if (d > other.r) {
        point.x += (other.x - point.x) * (1 - other.r / d)
        point.y += (other.y - point.y) * (1 - other.r / d)
      }
    }
  }
  return { root, areas: roots.flatMap(g => g.areas), overlaps, points: [...points.values()] }
}
