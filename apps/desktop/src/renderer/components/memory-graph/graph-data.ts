import { MEMORY_SUMMARY_MAX_CHARS, normalizeMemorySummary } from '@tboat/protocol'
import { layoutNetwork } from './network-layout'
import type {
  BuildKnowledgeGraphOptions,
  GraphCluster,
  GraphEdge,
  GraphMemoryInput,
  GraphTopic,
  GraphMemorySummaryNode,
  GraphScope,
  GraphSearchMatch,
  GraphTagNode,
  KnowledgeGraphModel,
  Vec3
} from './types'

export const DEFAULT_UNTAGGED_LABEL = '未归类'
export const DEFAULT_MAX_EDGES_PER_NODE = 5
export const DEFAULT_MAX_ORBIT_SUMMARIES = 24
export const DEFAULT_LAYOUT_ITERATIONS = 80

const DEFAULT_SCOPE_LABELS: Record<GraphScope, string> = {
  company: '公司知识',
  department: '部门知识',
  project: '项目知识',
  personal: '个人知识'
}

const SCOPE_ORDER: Record<GraphScope, number> = {
  company: 0,
  department: 1,
  project: 2,
  personal: 3
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Math.round(value * 10000) / 10000
  return Object.is(rounded, -0) ? 0 : rounded
}

function roundVec3(v: Vec3): Vec3 {
  return {
    x: round4(v.x),
    y: round4(v.y),
    z: round4(v.z)
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function hashUnitFloat(seed: string): number {
  return fnv1a32(seed) / 0x100000000
}

function vecLength(v: Vec3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z)
}

function vecDist(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function cleanTerm(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function memoryHasConflict(mem: GraphMemoryInput): boolean {
  if (typeof mem.conflictNote === 'string' && mem.conflictNote.trim().length > 0) {
    return true
  }
  const status = (mem.status ?? '').trim().toLowerCase()
  return status === 'conflicted' || status === 'conflict'
}

function toSummaryText(mem: GraphMemoryInput): string {
  return (
    normalizeMemorySummary(mem.summary, mem.title, MEMORY_SUMMARY_MAX_CHARS) ||
    normalizeMemorySummary(mem.content, mem.id, MEMORY_SUMMARY_MAX_CHARS)
  )
}

function parseTimestamp(value?: string): number {
  if (!value) return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

function extractNormalizedTerms(mem: GraphMemoryInput): Array<{ norm: string; display: string }> {
  const seen = new Map<string, string>()
  const combined = [...(mem.tags ?? []), ...(mem.domains ?? [])]
  for (const raw of combined) {
    if (typeof raw !== 'string') continue
    const cleaned = cleanTerm(raw)
    if (!cleaned) continue
    const norm = cleaned.toLowerCase()
    if (!seen.has(norm)) {
      seen.set(norm, cleaned)
    }
  }
  return Array.from(seen.entries())
    .map(([norm, display]) => ({ norm, display }))
    .sort((a, b) => compareStrings(a.norm, b.norm))
}

function resolveClusterIdentity(
  mem: GraphMemoryInput,
  scopeLabels: Record<GraphScope, string>
): { id: string; scope: GraphScope; explicitName?: string; fallbackLabel: string } {
  if (mem.scope === 'company') {
    return {
      id: 'company',
      scope: 'company',
      fallbackLabel: scopeLabels.company
    }
  }
  if (mem.scope === 'personal') {
    return {
      id: 'personal',
      scope: 'personal',
      fallbackLabel: scopeLabels.personal
    }
  }
  if (mem.scope === 'project') {
    const pid = typeof mem.projectId === 'string' ? mem.projectId.trim() : ''
    const pname = typeof mem.projectName === 'string' ? mem.projectName.trim() : ''
    const key = pid || pname
    return {
      id: key ? `project:${key}` : 'project',
      scope: 'project',
      explicitName: pname || undefined,
      fallbackLabel: pid || scopeLabels.project
    }
  }
  const did = typeof mem.departmentId === 'string' ? mem.departmentId.trim() : ''
  const dname = typeof mem.departmentName === 'string' ? mem.departmentName.trim() : ''
  const key = did || dname
  return {
    id: key ? `department:${key}` : 'department',
    scope: 'department',
    explicitName: dname || undefined,
    fallbackLabel: did || scopeLabels.department
  }
}

function computeTagRadius(memoryCount: number): number {
  const safeCount = Math.max(1, memoryCount)
  const raw = 1.15 + 0.32 * Math.log2(safeCount) + 0.08 * Math.sqrt(Math.max(0, safeCount - 1))
  return Math.min(3.2, raw)
}

function computeOrbitOffsets(
  tagNodeId: string,
  nodeRadius: number,
  count: number,
  maxOrbitSummaries: number
): Vec3[] {
  if (count <= 0) return []
  const innerLimit = Math.max(1, maxOrbitSummaries)
  const innerCount = Math.min(count, innerLimit)
  const innerRadius = nodeRadius + 3.6 + Math.min(3.2, Math.sqrt(Math.max(0, innerCount - 1)) * 0.65)
  const phase = hashUnitFloat(`${tagNodeId}#orbit`) * Math.PI * 2
  const offsets: Vec3[] = []

  for (let i = 0; i < count; i++) {
    const outer = i >= innerCount
    const n = outer ? count - innerCount : innerCount
    const angle = phase + (outer ? GOLDEN_ANGLE : 0) + (outer ? i - innerCount : i) * Math.PI * 2 / n
    const r = outer ? innerRadius + 2.8 : innerRadius
    offsets.push(roundVec3({ x: Math.cos(angle) * r, y: Math.sin(angle) * r, z: 0 }))
  }
  return offsets
}

interface InternalClusterAcc {
  id: string
  scope: GraphScope
  namedLabelCounts: Map<string, number>
  fallbackLabel: string
  memoryIds: Set<string>
  tagNodeIds: string[]
}

interface InternalTagAcc {
  id: string
  clusterId: string
  scope: GraphScope
  normKey: string
  isUntagged: boolean
  displayCounts: Map<string, number>
  memories: Array<{
    mem: GraphMemoryInput
    displayTags: string[]
  }>
}

interface CandidateEdge {
  id: string
  source: string
  target: string
  weight: number
  crossCluster: boolean
  kind: 'cooccurrence' | 'shared_tag'
  combinedNodeWeight: number
}

function pickWinningLabel(counts: Map<string, number>, fallback: string): string {
  let best = fallback
  let bestCount = -1
  for (const [label, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && compareStrings(label, best) < 0)) {
      best = label
      bestCount = count
    }
  }
  return best
}

// Work on the full co-occurrence graph, before the display edge budget is applied.
// Merge adjacent groups when their observed co-occurrence exceeds that expected
// from their weighted degrees. Lower resolution favors broad topics over pairs.
const TOPIC_RESOLUTION = 0.55

function partitionTags(nodes: GraphTagNode[], links: Map<string, Map<string, number>>): GraphTagNode[][] {
  const group = new Map(nodes.map(node => [node.id, node.id]))
  const members = new Map(nodes.map(node => [node.id, [node]]))
  const volume = new Map<string, number>()
  let total = 0
  for (const node of nodes) {
    let weight = 0
    for (const value of links.get(node.id)!.values()) weight += value
    volume.set(node.id, weight)
    total += weight
  }
  let changed = total > 0
  while (changed) {
    changed = false
    const choices = new Map<string, string>()
    for (const [id, tags] of members) {
      const neighbors = new Map<string, number>()
      for (const tag of tags) {
        for (const [other, strength] of links.get(tag.id)!) {
          const key = group.get(other)!
          if (key !== id) neighbors.set(key, (neighbors.get(key) ?? 0) + strength)
        }
      }
      let best = id
      let gain = 0
      for (const [key, weight] of neighbors) {
        const expected = volume.get(id)! * volume.get(key)! / total
        const next = weight - TOPIC_RESOLUTION * expected
        if (next > gain || (next === gain && gain > 0 && key < best)) {
          gain = next
          best = key
        }
      }
      if (best !== id) choices.set(id, best)
    }
    // Only join mutual strongest neighbors. A hub cannot swallow every
    // other topic just because it came first in the input.
    for (const [id, best] of choices) {
      if (choices.get(best) !== id || id > best) continue
      const tags = members.get(id)!
      for (const tag of tags) group.set(tag.id, best)
      members.get(best)!.push(...tags)
      volume.set(best, volume.get(best)! + volume.get(id)!)
      members.delete(id)
      changed = true
    }
  }
  return [...members.values()]
}

export function buildKnowledgeGraph(
  memories: readonly GraphMemoryInput[],
  options: BuildKnowledgeGraphOptions = {}
): KnowledgeGraphModel {
  if (!memories || memories.length === 0) {
    return {
      clusters: [],
      tagNodes: [],
      edges: [],
      totalMemories: 0,
      totalTags: 0,
      boundsRadius: 0
    }
  }

  const scopeLabels: Record<GraphScope, string> = {
    company: options.scopeLabels?.company || DEFAULT_SCOPE_LABELS.company,
    department: options.scopeLabels?.department || DEFAULT_SCOPE_LABELS.department,
    project: options.scopeLabels?.project || DEFAULT_SCOPE_LABELS.project,
    personal: options.scopeLabels?.personal || DEFAULT_SCOPE_LABELS.personal
  }
  const untaggedLabel =
    typeof options.untaggedLabel === 'string' && options.untaggedLabel.trim().length > 0
      ? options.untaggedLabel.trim()
      : DEFAULT_UNTAGGED_LABEL
  const maxEdgesPerNode = Math.max(0, Math.floor(options.maxEdgesPerNode ?? DEFAULT_MAX_EDGES_PER_NODE))
  const maxOrbitSummaries = Math.max(
    1,
    Math.floor(options.maxOrbitSummaries ?? DEFAULT_MAX_ORBIT_SUMMARIES)
  )
  const layoutIterations = Math.max(
    0,
    Math.floor(options.layoutIterations ?? DEFAULT_LAYOUT_ITERATIONS)
  )

  // Deduplicate by id (last wins on exact same id, then sort deterministically by id ASC)
  const dedupedById = new Map<string, GraphMemoryInput>()
  for (const mem of memories) {
    if (!mem || typeof mem.id !== 'string' || !mem.id) continue
    dedupedById.set(mem.id, mem)
  }
  const sortedMemories = Array.from(dedupedById.values()).sort((a, b) => compareStrings(a.id, b.id))

  if (sortedMemories.length === 0) {
    return {
      clusters: [],
      tagNodes: [],
      edges: [],
      totalMemories: 0,
      totalTags: 0,
      boundsRadius: 0
    }
  }

  const clusterMap = new Map<string, InternalClusterAcc>()
  const tagMap = new Map<string, InternalTagAcc>()
  const leadingCounts = new Map<string, number>()
  const cooccurrenceCounts = new Map<string, { source: string; target: string; weight: number }>()

  for (const mem of sortedMemories) {
    const clusterIdentity = resolveClusterIdentity(mem, scopeLabels)
    let clusterAcc = clusterMap.get(clusterIdentity.id)
    if (!clusterAcc) {
      clusterAcc = {
        id: clusterIdentity.id,
        scope: clusterIdentity.scope,
        namedLabelCounts: new Map<string, number>(),
        fallbackLabel: clusterIdentity.fallbackLabel,
        memoryIds: new Set<string>(),
        tagNodeIds: []
      }
      clusterMap.set(clusterIdentity.id, clusterAcc)
    }
    clusterAcc.memoryIds.add(mem.id)
    if (clusterIdentity.explicitName) {
      clusterAcc.namedLabelCounts.set(
        clusterIdentity.explicitName,
        (clusterAcc.namedLabelCounts.get(clusterIdentity.explicitName) ?? 0) + 1
      )
    }

    const terms = extractNormalizedTerms(mem)
    const displayTags = terms.map((t) => t.display)

    if (terms.length === 0) {
      const tagId = `${clusterAcc.id}::__untagged__`
      let tagAcc = tagMap.get(tagId)
      if (!tagAcc) {
        tagAcc = {
          id: tagId,
          clusterId: clusterAcc.id,
          scope: clusterAcc.scope,
          normKey: '__untagged__',
          isUntagged: true,
          displayCounts: new Map<string, number>(),
          memories: []
        }
        tagMap.set(tagId, tagAcc)
        clusterAcc.tagNodeIds.push(tagId)
      }
      tagAcc.memories.push({ mem, displayTags })
    } else {
      const first = cleanTerm(mem.domains?.[0] || mem.tags?.[0] || '').toLowerCase()
      const attachedTagIds: string[] = []
      for (const term of terms) {
        const tagId = `${clusterAcc.id}::tag::${term.norm}`
        let tagAcc = tagMap.get(tagId)
        if (!tagAcc) {
          tagAcc = {
            id: tagId,
            clusterId: clusterAcc.id,
            scope: clusterAcc.scope,
            normKey: term.norm,
            isUntagged: false,
            displayCounts: new Map<string, number>(),
            memories: []
          }
          tagMap.set(tagId, tagAcc)
          clusterAcc.tagNodeIds.push(tagId)
        }
        tagAcc.displayCounts.set(term.display, (tagAcc.displayCounts.get(term.display) ?? 0) + 1)
        tagAcc.memories.push({ mem, displayTags })
        attachedTagIds.push(tagId)
        if (term.norm === first) leadingCounts.set(tagId, (leadingCounts.get(tagId) ?? 0) + 1)
      }

      // Accumulate within-cluster co-occurrence edges between tags on the same memory
      attachedTagIds.sort(compareStrings)
      for (let i = 0; i < attachedTagIds.length; i += 1) {
        for (let j = i + 1; j < attachedTagIds.length; j += 1) {
          const source = attachedTagIds[i]
          const target = attachedTagIds[j]
          const pairKey = `${source}\u0000${target}`
          const existing = cooccurrenceCounts.get(pairKey)
          if (existing) {
            existing.weight += 1
          } else {
            cooccurrenceCounts.set(pairKey, { source, target, weight: 1 })
          }
        }
      }
    }
  }

  // Sort clusters deterministically: scope order -> memoryCount DESC -> label ASC -> id ASC
  const sortedClusters = Array.from(clusterMap.values()).sort((a, b) => {
    const scopeDiff = SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]
    if (scopeDiff !== 0) return scopeDiff
    const countDiff = b.memoryIds.size - a.memoryIds.size
    if (countDiff !== 0) return countDiff
    const labelA = pickWinningLabel(a.namedLabelCounts, a.fallbackLabel)
    const labelB = pickWinningLabel(b.namedLabelCounts, b.fallbackLabel)
    const labelDiff = compareStrings(labelA, labelB)
    if (labelDiff !== 0) return labelDiff
    return compareStrings(a.id, b.id)
  })

  // Build tag nodes and their summaries
  const tagNodes: GraphTagNode[] = []
  const tagNodeById = new Map<string, GraphTagNode>()
  const normKeyToNodes = new Map<string, GraphTagNode[]>()

  for (const clusterAcc of sortedClusters) {
    clusterAcc.tagNodeIds.sort((idA, idB) => {
      const a = tagMap.get(idA)!
      const b = tagMap.get(idB)!
      if (a.isUntagged !== b.isUntagged) return a.isUntagged ? 1 : -1
      const countDiff = b.memories.length - a.memories.length
      if (countDiff !== 0) return countDiff
      return compareStrings(a.id, b.id)
    })

    for (const tagId of clusterAcc.tagNodeIds) {
      const acc = tagMap.get(tagId)!
      const tagDisplay = acc.isUntagged
        ? untaggedLabel
        : pickWinningLabel(acc.displayCounts, acc.normKey)
      const memoryCount = acc.memories.length
      const radius = computeTagRadius(memoryCount)

      // Sort summaries by updatedAt DESC, tie-break id ASC
      const sortedEntries = [...acc.memories].sort((a, b) => {
        const tsA = parseTimestamp(a.mem.updatedAt)
        const tsB = parseTimestamp(b.mem.updatedAt)
        if (tsA !== tsB) return tsB - tsA
        const strA = a.mem.updatedAt ?? ''
        const strB = b.mem.updatedAt ?? ''
        if (strA !== strB) return compareStrings(strB, strA)
        return compareStrings(a.mem.id, b.mem.id)
      })

      const orbitOffsets = computeOrbitOffsets(acc.id, radius, sortedEntries.length, maxOrbitSummaries)
      const summaries: GraphMemorySummaryNode[] = sortedEntries.map((entry, idx) => {
        const { mem, displayTags } = entry
        return {
          id: mem.id,
          tagNodeId: acc.id,
          scope: mem.scope,
          summary: toSummaryText(mem),
          title: mem.title,
          tags: displayTags,
          status: mem.status,
          hasConflict: memoryHasConflict(mem),
          updatedAt: mem.updatedAt,
          orbitOffset: orbitOffsets[idx],
          isPersonal: mem.isPersonal ?? mem.scope === 'personal'
        }
      })

      const tagNode: GraphTagNode = {
        id: acc.id,
        clusterId: acc.clusterId,
        scope: acc.scope,
        tag: tagDisplay,
        isUntagged: acc.isUntagged,
        memoryCount,
        position: { x: 0, y: 0, z: 0 },
        radius: round4(radius),
        memoryIds: summaries.map((s) => s.id),
        summaries,
        hasConflict: summaries.some((s) => s.hasConflict)
      }

      tagNodes.push(tagNode)
      tagNodeById.set(tagNode.id, tagNode)

      if (!acc.isUntagged) {
        const bucket = normKeyToNodes.get(acc.normKey)
        if (bucket) {
          bucket.push(tagNode)
        } else {
          normKeyToNodes.set(acc.normKey, [tagNode])
        }
      }
    }
  }

  const candidates: CandidateEdge[] = []

  for (const { source, target, weight } of cooccurrenceCounts.values()) {
    const u = tagNodeById.get(source)
    const v = tagNodeById.get(target)
    if (!u || !v) continue
    candidates.push({
      id: `co::${source}::${target}`,
      source,
      target,
      weight,
      crossCluster: false,
      kind: 'cooccurrence',
      combinedNodeWeight: u.memoryCount + v.memoryCount
    })
  }

  for (const sharedNodes of normKeyToNodes.values()) {
    if (sharedNodes.length < 2) continue
    const ordered = [...sharedNodes].sort((a, b) => compareStrings(a.id, b.id))
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const u = ordered[i]
        const v = ordered[j]
        if (u.clusterId === v.clusterId) continue
        candidates.push({
          id: `bridge::${u.id}::${v.id}`,
          source: u.id,
          target: v.id,
          weight: Math.max(1, Math.min(u.memoryCount, v.memoryCount)),
          crossCluster: true,
          kind: 'shared_tag',
          combinedNodeWeight: u.memoryCount + v.memoryCount
        })
      }
    }
  }

  // Sort candidate edges prioritizing highest weight, then combined node weight, then deterministic id
  candidates.sort((a, b) => {
    if (a.weight !== b.weight) return b.weight - a.weight
    if (a.combinedNodeWeight !== b.combinedNodeWeight) {
      return b.combinedNodeWeight - a.combinedNodeWeight
    }
    if (a.crossCluster !== b.crossCluster) return a.crossCluster ? 1 : -1
    return compareStrings(a.id, b.id)
  })

  const edges: GraphEdge[] = []
  if (maxEdgesPerNode > 0) {
    const degree = new Map<string, number>()
    for (const c of candidates) {
      const degU = degree.get(c.source) ?? 0
      const degV = degree.get(c.target) ?? 0
      if (degU >= maxEdgesPerNode || degV >= maxEdgesPerNode) continue
      degree.set(c.source, degU + 1)
      degree.set(c.target, degV + 1)
      edges.push({
        id: c.id,
        source: c.source,
        target: c.target,
        weight: c.weight,
        crossCluster: c.crossCluster,
        kind: c.kind
      })
    }
  }

  const neighbors = new Map(tagNodes.map(node => [node.id, new Map<string, number>()]))
  for (const { source, target, weight } of cooccurrenceCounts.values()) {
    neighbors.get(source)!.set(target, weight)
    neighbors.get(target)!.set(source, weight)
  }
  const clusters: GraphCluster[] = sortedClusters.map(acc => {
    const members = acc.tagNodeIds.map(id => tagNodeById.get(id)!)
    const topics = new Map<string, GraphTopic>()
    const unclassified = new Set<string>()
    const addTopic = (node: GraphTagNode, memoryId: string) => {
      const topic: GraphTopic = topics.get(node.id) ?? { id: node.id, label: node.tag, memoryIds: [], tags: [] }
      topic.memoryIds.push(memoryId)
      topics.set(node.id, topic)
    }

    // Explicit domains are allowed to overlap. Use co-occurrence communities
    // for records without a domain, including local personal notes.
    for (const id of acc.memoryIds) {
      const domains = new Set((dedupedById.get(id)!.domains ?? []).map(d => cleanTerm(d).toLowerCase()).filter(Boolean))
      if (!domains.size) unclassified.add(id)
      for (const domain of domains) addTopic(tagNodeById.get(acc.id + '::tag::' + domain)!, id)
    }
    if (unclassified.size) {
      for (const nodes of partitionTags(members, neighbors)) {
        nodes.sort((a, b) => b.memoryCount - a.memoryCount ||
          (leadingCounts.get(b.id) ?? 0) - (leadingCounts.get(a.id) ?? 0) ||
          neighbors.get(b.id)!.size - neighbors.get(a.id)!.size || compareStrings(a.id, b.id))
        const ids = new Set(nodes.flatMap(n => n.memoryIds))
        for (const id of ids) if (unclassified.has(id)) addTopic(nodes[0], id)
      }
    }
    // A tag has one anchor even when multiple topics refer to it.
    const owners = new Map<string, GraphTopic[]>()
    for (const topic of topics.values()) {
      for (const id of topic.memoryIds) {
        if (!owners.has(id)) owners.set(id, [])
        owners.get(id)!.push(topic)
      }
    }
    for (const member of members) {
      let anchor = topics.get(member.id)
      if (!anchor) {
        const counts = new Map<GraphTopic, number>()
        for (const id of member.memoryIds) {
          for (const topic of owners.get(id)!) counts.set(topic, (counts.get(topic) ?? 0) + 1)
        }
        anchor = [...counts].sort((a, b) => b[1] - a[1] || compareStrings(a[0].id, b[0].id))[0][0]
      }
      anchor.tags.push(member)
    }

    const label = pickWinningLabel(acc.namedLabelCounts, acc.fallbackLabel)
    return {
      id: acc.id, scope: acc.scope, label,
      sublabel: label !== scopeLabels[acc.scope] ? scopeLabels[acc.scope] : undefined,
      center: { x: 0, y: 0, z: 0 }, radius: 0,
      memoryCount: acc.memoryIds.size, tagCount: members.length, topics: [...topics.values()]
    }
  })

  const network = layoutNetwork(clusters, tagNodes, dedupedById, scopeLabels, layoutIterations)
  let boundsRadius = network.root.r
  for (const cluster of clusters) {
    const nodes = cluster.topics.flatMap(t => t.tags)
    cluster.center = roundVec3({
      x: nodes.reduce((sum, n) => sum + n.position.x, 0) / nodes.length,
      y: nodes.reduce((sum, n) => sum + n.position.y, 0) / nodes.length,
      z: 0
    })
    cluster.radius = Math.max(...nodes.map(n => vecDist(n.position, cluster.center) + n.radius))
    boundsRadius = Math.max(boundsRadius, vecLength(cluster.center) + cluster.radius)
  }

  return {
    network,
    clusters,
    tagNodes,
    edges,
    totalMemories: sortedMemories.length,
    totalTags: tagNodes.length,
    boundsRadius: round4(boundsRadius)
  }
}

export function computeGraphSearchMatches(
  model: KnowledgeGraphModel,
  query: string
): GraphSearchMatch {
  const matchedTagIds = new Set<string>()
  const matchedMemoryIds = new Set<string>()
  const q = (query ?? '').trim().toLowerCase()

  if (!q) {
    return {
      matchedTagIds,
      matchedMemoryIds,
      primaryFocusTagId: null
    }
  }

  let bestTagId: string | null = null
  let bestTier = -1
  let bestDirectMatches = -1
  let bestMemoryCount = -1
  let bestIsRealTag = false

  for (const node of model.tagNodes) {
    const tagLower = node.tag.toLowerCase()
    const exactTag = tagLower === q
    const tagSubstring = exactTag || tagLower.includes(q)

    let directSummaryMatches = 0
    for (const summary of node.summaries) {
      const summaryMatch =
        summary.summary.toLowerCase().includes(q) || summary.title.toLowerCase().includes(q)
      if (summaryMatch) {
        directSummaryMatches += 1
        matchedMemoryIds.add(summary.id)
      }
    }

    if (tagSubstring) {
      for (const memId of node.memoryIds) {
        matchedMemoryIds.add(memId)
      }
    }

    if (tagSubstring || directSummaryMatches > 0) {
      matchedTagIds.add(node.id)

      const tier = exactTag ? 3 : tagSubstring ? 2 : 1
      const isRealTag = !node.isUntagged
      const isBetter =
        tier > bestTier ||
        (tier === bestTier && directSummaryMatches > bestDirectMatches) ||
        (tier === bestTier &&
          directSummaryMatches === bestDirectMatches &&
          node.memoryCount > bestMemoryCount) ||
        (tier === bestTier &&
          directSummaryMatches === bestDirectMatches &&
          node.memoryCount === bestMemoryCount &&
          isRealTag &&
          !bestIsRealTag) ||
        (tier === bestTier &&
          directSummaryMatches === bestDirectMatches &&
          node.memoryCount === bestMemoryCount &&
          isRealTag === bestIsRealTag &&
          bestTagId !== null &&
          compareStrings(node.id, bestTagId) < 0)

      if (isBetter) {
        bestTagId = node.id
        bestTier = tier
        bestDirectMatches = directSummaryMatches
        bestMemoryCount = node.memoryCount
        bestIsRealTag = isRealTag
      }
    }
  }

  return {
    matchedTagIds,
    matchedMemoryIds,
    primaryFocusTagId: bestTagId
  }
}
