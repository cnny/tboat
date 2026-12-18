import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildKnowledgeGraph,
  computeGraphSearchMatches,
  DEFAULT_MAX_EDGES_PER_NODE,
  DEFAULT_MAX_ORBIT_SUMMARIES,
  DEFAULT_UNTAGGED_LABEL
} from '../src/renderer/components/memory-graph/graph-data.js'
import type { GraphMemoryInput, Vec3 } from '../src/renderer/components/memory-graph/types.js'

function dist3(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function len3(v: Vec3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z)
}

function assertFiniteVec3(v: Vec3, label: string): void {
  assert.ok(Number.isFinite(v.x), `${label}.x must be finite`)
  assert.ok(Number.isFinite(v.y), `${label}.y must be finite`)
  assert.ok(Number.isFinite(v.z), `${label}.z must be finite`)
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

test('buildKnowledgeGraph returns empty model for empty input', () => {
  const model = buildKnowledgeGraph([])
  assert.deepEqual(model, {
    clusters: [],
    tagNodes: [],
    edges: [],
    totalMemories: 0,
    totalTags: 0,
    boundsRadius: 0
  })
})

test('buildKnowledgeGraph is strictly deterministic across repeated calls and input permutations', () => {
  const memories: GraphMemoryInput[] = [
    {
      id: 'm1',
      title: 'Auth token lifecycle',
      summary: 'JWT 轮换周期 24h',
      scope: 'company',
      tags: ['Auth', 'Security'],
      updatedAt: '2026-12-10T10:00:00Z'
    },
    {
      id: 'm2',
      title: 'CPM billing rule',
      summary: '千次曝光计费门槛',
      scope: 'project',
      projectId: 'p-ads',
      projectName: '广告投放',
      tags: ['CPM', 'Auth'],
      updatedAt: '2026-12-12T08:00:00Z'
    },
    {
      id: 'm3',
      title: 'Frontend build pipeline',
      summary: 'Vite 代码分割配置',
      scope: 'department',
      departmentId: 'd-fe',
      departmentName: '前端架构组',
      tags: ['Vite', 'Build'],
      updatedAt: '2026-12-11T09:00:00Z'
    },
    {
      id: 'm4',
      title: 'Personal shell aliases',
      summary: '本地开发快捷脚本',
      scope: 'personal',
      tags: ['Build', 'DX'],
      isPersonal: true,
      updatedAt: '2026-12-13T12:00:00Z'
    }
  ]

  const first = buildKnowledgeGraph(memories)
  const second = buildKnowledgeGraph(memories)
  const reversed = buildKnowledgeGraph([...memories].reverse())

  assert.deepEqual(first, second)
  assert.deepEqual(first, reversed)
  assert.equal(first.totalMemories, 4)
  assert.ok(Number.isFinite(first.boundsRadius) && first.boundsRadius > 0)
  for (const c of first.clusters) {
    assertFiniteVec3(c.center, `cluster ${c.id}`)
    assert.ok(Number.isFinite(c.radius) && c.radius > 0)
  }
  for (const n of first.tagNodes) {
    assertFiniteVec3(n.position, `node ${n.id}`)
    assert.ok(Number.isFinite(n.radius) && n.radius >= 1.15 && n.radius <= 3.2)
  }
})

test('clusters multi-scope, multi-project, and department memories accurately with distinct memory counts', () => {
  const memories: GraphMemoryInput[] = [
    {
      id: 'c1',
      title: 'Company policy',
      scope: 'company',
      tags: ['Compliance', 'Security']
    },
    {
      id: 'p1',
      title: 'Alpha service note',
      scope: 'project',
      projectId: 'proj-alpha',
      projectName: null,
      tags: ['API', 'Cache']
    },
    {
      id: 'p2',
      title: 'Alpha deployment',
      scope: 'project',
      projectId: 'proj-alpha',
      projectName: 'Alpha 平台',
      tags: ['API']
    },
    {
      id: 'p3',
      title: 'Beta mobile setup',
      scope: 'project',
      projectId: 'proj-beta',
      tags: ['iOS']
    },
    {
      id: 'd1',
      title: 'Backend SLO',
      scope: 'department',
      departmentId: 'dept-core',
      departmentName: '基础架构部',
      tags: ['SLO']
    },
    {
      id: 'u1',
      title: 'My daily notes',
      scope: 'personal',
      tags: ['Notes'],
      isPersonal: true
    }
  ]

  const model = buildKnowledgeGraph(memories, {
    scopeLabels: {
      company: 'Company',
      department: 'Department',
      project: 'Project',
      personal: 'Personal'
    }
  })

  assert.equal(model.totalMemories, 6)
  assert.equal(model.clusters.length, 5)

  const byId = new Map(model.clusters.map((c) => [c.id, c]))
  assert.equal(byId.get('company')?.label, 'Company')
  assert.equal(byId.get('company')?.memoryCount, 1) // 1 memory with 2 tags -> still 1 distinct memory
  assert.equal(byId.get('company')?.tagCount, 2)

  // Explicit projectName wins over raw projectId even when one memory omits projectName
  assert.equal(byId.get('project:proj-alpha')?.label, 'Alpha 平台')
  assert.equal(byId.get('project:proj-alpha')?.sublabel, 'Project')
  assert.equal(byId.get('project:proj-alpha')?.memoryCount, 2)

  // Falls back to projectId when projectName is absent
  assert.equal(byId.get('project:proj-beta')?.label, 'proj-beta')
  assert.equal(byId.get('project:proj-beta')?.memoryCount, 1)

  assert.equal(byId.get('department:dept-core')?.label, '基础架构部')
  assert.equal(byId.get('department:dept-core')?.sublabel, 'Department')

  assert.equal(byId.get('personal')?.label, 'Personal')
  assert.equal(byId.get('personal')?.memoryCount, 1)
})

test('folds tags + domains case-insensitively with highest-frequency casing and isolates untagged bucket', () => {
  const memories: GraphMemoryInput[] = [
    {
      id: 'm1',
      title: 'Billing quota',
      scope: 'company',
      tags: ['  CPM ', 'cpm'], // duplicate on same memory -> counted once
      domains: ['Billing']
    },
    {
      id: 'm2',
      title: 'Ad pacing',
      scope: 'company',
      tags: ['CPM'],
      domains: ['  billing  ']
    },
    {
      id: 'm3',
      title: 'Budget guard',
      scope: 'company',
      tags: ['cpm']
    },
    {
      id: 'm4',
      title: 'Domain-only memory',
      scope: 'company',
      tags: [],
      domains: ['Observability']
    },
    {
      id: 'm5',
      title: 'No tags company',
      scope: 'company',
      tags: ['   ', ''],
      domains: []
    },
    {
      id: 'm6',
      title: 'No tags personal',
      scope: 'personal',
      tags: []
    }
  ]

  const model = buildKnowledgeGraph(memories, { untaggedLabel: '未分类' })
  assert.equal(model.totalMemories, 6)

  const cpmNode = model.tagNodes.find((n) => n.id === 'company::tag::cpm')
  assert.ok(cpmNode, 'expected folded CPM tag node')
  assert.equal(cpmNode.tag, 'CPM') // 'CPM' appears 2x vs 'cpm' 1x
  assert.equal(cpmNode.memoryCount, 3) // m1 not double-counted

  const obsNode = model.tagNodes.find((n) => n.id === 'company::tag::observability')
  assert.ok(obsNode, 'domains fallback must create a real tag node')
  assert.equal(obsNode.tag, 'Observability')
  assert.equal(obsNode.isUntagged, false)
  assert.deepEqual(obsNode.memoryIds, ['m4'])

  const companyUntagged = model.tagNodes.find((n) => n.clusterId === 'company' && n.isUntagged)
  const personalUntagged = model.tagNodes.find((n) => n.clusterId === 'personal' && n.isUntagged)
  assert.ok(companyUntagged)
  assert.ok(personalUntagged)
  assert.equal(companyUntagged.tag, '未分类')
  assert.deepEqual(companyUntagged.memoryIds, ['m5'])
  assert.deepEqual(personalUntagged.memoryIds, ['m6'])

  // Untagged buckets across clusters must NOT be linked by a cross-cluster shared_tag bridge
  const untaggedBridge = model.edges.find(
    (e) =>
      (e.source === companyUntagged.id && e.target === personalUntagged.id) ||
      (e.source === personalUntagged.id && e.target === companyUntagged.id)
  )
  assert.equal(untaggedBridge, undefined)

  // Default untagged label check
  const defaultUntaggedModel = buildKnowledgeGraph([{ id: 'x', title: 'Blank', scope: 'company', tags: [] }])
  assert.equal(defaultUntaggedModel.tagNodes[0]?.tag, DEFAULT_UNTAGGED_LABEL)
})

test('builds co-occurrence edges and cross-cluster shared_tag bridges with strict per-node edge cap', () => {
  const memories: GraphMemoryInput[] = [
    // Cross-cluster shared tag: Auth in company + proj-a
    { id: 'c1', title: 'Company Auth', scope: 'company', tags: ['Auth', 'SSO'] },
    { id: 'c2', title: 'Company Auth 2', scope: 'company', tags: ['Auth', 'SSO'] },
    { id: 'p1', title: 'Project Auth', scope: 'project', projectId: 'proj-a', tags: ['auth', 'Gateway'] }
  ]

  // Build a dense hub tag 'Hub' in proj-b co-occurring with 9 other tags at weights 1..9
  for (let targetIdx = 1; targetIdx <= 9; targetIdx += 1) {
    for (let rep = 0; rep < targetIdx; rep += 1) {
      memories.push({
        id: `hub-${targetIdx}-${rep}`,
        title: `Hub memory ${targetIdx}-${rep}`,
        scope: 'project',
        projectId: 'proj-b',
        tags: ['Hub', `Leaf${targetIdx}`]
      })
    }
  }

  const model = buildKnowledgeGraph(memories)

  // Verify co-occurrence weight = 2 between company Auth and SSO
  const authSsoEdge = model.edges.find(
    (e) =>
      e.kind === 'cooccurrence' &&
      !e.crossCluster &&
      ((e.source === 'company::tag::auth' && e.target === 'company::tag::sso') ||
        (e.source === 'company::tag::sso' && e.target === 'company::tag::auth'))
  )
  assert.ok(authSsoEdge, 'expected within-cluster co-occurrence edge')
  assert.equal(authSsoEdge.weight, 2)

  // Verify cross-cluster shared_tag bridge between company Auth and proj-a auth
  const bridgeEdge = model.edges.find(
    (e) =>
      e.kind === 'shared_tag' &&
      e.crossCluster &&
      ((e.source === 'company::tag::auth' && e.target === 'project:proj-a::tag::auth') ||
        (e.source === 'project:proj-a::tag::auth' && e.target === 'company::tag::auth'))
  )
  assert.ok(bridgeEdge, 'expected cross-cluster shared_tag bridge')
  assert.equal(bridgeEdge.weight, 1)

  // Verify every node strictly respects DEFAULT_MAX_EDGES_PER_NODE = 5
  const degree = new Map<string, number>()
  for (const e of model.edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1)
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1)
  }
  for (const [nodeId, deg] of degree.entries()) {
    assert.ok(
      deg <= DEFAULT_MAX_EDGES_PER_NODE,
      `node ${nodeId} exceeded edge cap: ${deg} > ${DEFAULT_MAX_EDGES_PER_NODE}`
    )
  }

  // Verify Hub kept the top-5 highest-weight edges (weights 9, 8, 7, 6, 5)
  const hubId = 'project:proj-b::tag::hub'
  const hubEdges = model.edges.filter((e) => e.source === hubId || e.target === hubId)
  assert.equal(hubEdges.length, DEFAULT_MAX_EDGES_PER_NODE)
  const hubWeights = hubEdges.map((e) => e.weight).sort((a, b) => b - a)
  assert.deepEqual(hubWeights, [9, 8, 7, 6, 5])
})

test('maintains non-overlapping 3D separation, monotonic node radii, and cohesive multi-cluster geometry', () => {
  const memories: GraphMemoryInput[] = []
  const scopes: Array<{
    scope: GraphMemoryInput['scope']
    projectId?: string
    departmentId?: string
    prefix: string
  }> = [
    { scope: 'company', prefix: 'co' },
    { scope: 'department', departmentId: 'dept-1', prefix: 'dp' },
    { scope: 'project', projectId: 'proj-1', prefix: 'p1' },
    { scope: 'project', projectId: 'proj-2', prefix: 'p2' }
  ]

  let seq = 0
  for (const cfg of scopes) {
    for (let t = 0; t < 8; t += 1) {
      const repeats = t === 0 ? 12 : t === 1 ? 5 : 1
      for (let r = 0; r < repeats; r += 1) {
        seq += 1
        memories.push({
          id: `mem-${seq}`,
          title: `Memory ${seq}`,
          scope: cfg.scope,
          projectId: cfg.projectId,
          departmentId: cfg.departmentId,
          tags: [`${cfg.prefix}-tag-${t}`, ...(t > 0 ? [`${cfg.prefix}-tag-0`] : [])]
        })
      }
    }
  }

  const model = buildKnowledgeGraph(memories)
  assert.equal(model.clusters.length, 4)
  assert.equal(model.tagNodes.length, 32)

  // Every pair of tag spheres must be strictly non-overlapping in 3D space
  for (let i = 0; i < model.tagNodes.length; i += 1) {
    for (let j = i + 1; j < model.tagNodes.length; j += 1) {
      const a = model.tagNodes[i]
      const b = model.tagNodes[j]
      const d = dist3(a.position, b.position)
      assert.ok(
        d > a.radius + b.radius + 0.5,
        `nodes ${a.id} and ${b.id} overlap or touch too closely: dist=${d}, rA=${a.radius}, rB=${b.radius}`
      )
    }
  }

  // Monotonic radius growth with memoryCount
  const hub = model.tagNodes.find((n) => n.tag === 'co-tag-0')!
  const mid = model.tagNodes.find((n) => n.tag === 'co-tag-1')!
  const leaf = model.tagNodes.find((n) => n.tag === 'co-tag-2')!
  assert.ok(hub.radius > mid.radius && mid.radius > leaf.radius)
  assert.ok(leaf.radius >= 1.15 && hub.radius <= 3.2)

  // Average within-cluster distance must be strictly smaller than average cross-cluster distance
  let withinSum = 0
  let withinCount = 0
  let crossSum = 0
  let crossCount = 0
  for (let i = 0; i < model.tagNodes.length; i += 1) {
    for (let j = i + 1; j < model.tagNodes.length; j += 1) {
      const a = model.tagNodes[i]
      const b = model.tagNodes[j]
      const d = dist3(a.position, b.position)
      if (a.clusterId === b.clusterId) {
        withinSum += d
        withinCount += 1
      } else {
        crossSum += d
        crossCount += 1
      }
    }
  }
  assert.ok(withinSum / withinCount < (crossSum / crossCount) * 0.65)

  // Cluster bounding spheres and overall boundsRadius cover all nodes
  const clusterById = new Map(model.clusters.map((c) => [c.id, c]))
  for (const node of model.tagNodes) {
    const cluster = clusterById.get(node.clusterId)!
    assert.ok(dist3(node.position, cluster.center) + node.radius <= cluster.radius + 0.01)
    assert.ok(len3(node.position) + node.radius <= model.boundsRadius + 0.01)
  }
})

test('normalizes 15-char CJK/emoji summaries safely, propagates conflicts, sorts summaries, and computes 3D orbit offsets', () => {
  const memories: GraphMemoryInput[] = [
    {
      id: 'm-emoji',
      title: 'Emoji Fallback',
      summary: '🚀🔥数据库连接池上限配置与超时熔断规范说明',
      scope: 'company',
      tags: ['DB'],
      status: 'conflicted',
      updatedAt: '2026-12-15T10:00:00Z'
    },
    {
      id: 'm-fallback',
      title: '  PostgreSQL   连接池上限   与超时规范配置说明  ',
      summary: '   \n\t  ',
      scope: 'company',
      tags: ['DB'],
      conflictNote: '与新版本配置冲突',
      updatedAt: '2026-12-16T10:00:00Z'
    },
    {
      id: 'm-content-fallback',
      title: '   ',
      summary: null,
      content: '核心回退内容超过十五个字符的时候也会被截断处理',
      scope: 'company',
      tags: ['DB'],
      updatedAt: '2026-12-16T10:00:00Z'
    }
  ]

  // Add 27 more memories under DB so total = 30 (> DEFAULT_MAX_ORBIT_SUMMARIES = 24)
  for (let i = 1; i <= 27; i += 1) {
    memories.push({
      id: `m-extra-${String(i).padStart(2, '0')}`,
      title: `DB rule ${i}`,
      summary: `数据库规则 ${i}`,
      scope: 'company',
      tags: ['DB'],
      updatedAt: i <= 25 ? `2026-11-${String(i).padStart(2, '0')}T00:00:00Z` : undefined
    })
  }

  const model = buildKnowledgeGraph(memories)
  const dbNode = model.tagNodes.find((n) => n.tag === 'DB')!
  assert.equal(dbNode.memoryCount, 30)
  assert.equal(dbNode.summaries.length, 30)
  assert.equal(dbNode.hasConflict, true)

  // Verify sorting: updatedAt DESC, tie-break id ASC, missing updatedAt last
  assert.equal(dbNode.summaries[0].id, 'm-content-fallback') // 2026-12-16, 'm-content-fallback' < 'm-fallback'
  assert.equal(dbNode.summaries[1].id, 'm-fallback') // 2026-12-16
  assert.equal(dbNode.summaries[2].id, 'm-emoji') // 2026-12-15
  assert.equal(dbNode.summaries[28].id, 'm-extra-26') // undefined updatedAt
  assert.equal(dbNode.summaries[29].id, 'm-extra-27')

  // Verify 15-code-point clamp and zero broken surrogate pairs
  const emojiSummary = dbNode.summaries.find((s) => s.id === 'm-emoji')!
  assert.equal(Array.from(emojiSummary.summary).length, 15)
  assert.equal(hasLoneSurrogate(emojiSummary.summary), false)
  assert.equal(emojiSummary.hasConflict, true)

  const fallbackSummary = dbNode.summaries.find((s) => s.id === 'm-fallback')!
  assert.equal(Array.from(fallbackSummary.summary).length, 15)
  assert.equal(fallbackSummary.summary, 'PostgreSQL 连接池上')
  assert.equal(fallbackSummary.hasConflict, true)

  const contentFallback = dbNode.summaries.find((s) => s.id === 'm-content-fallback')!
  assert.equal(Array.from(contentFallback.summary).length, 15)
  assert.equal(contentFallback.hasConflict, false)

  // Verify orbit offsets: first 24 on inner shell, remaining 6 on outer shell, well-spaced in 3D
  const innerRadii = dbNode.summaries.slice(0, DEFAULT_MAX_ORBIT_SUMMARIES).map((s) => len3(s.orbitOffset))
  const outerRadii = dbNode.summaries.slice(DEFAULT_MAX_ORBIT_SUMMARIES).map((s) => len3(s.orbitOffset))
  for (const r of innerRadii) {
    assert.ok(
      r >= dbNode.radius + 3.5 && r <= dbNode.radius + 6.9,
      `inner orbit radius out of expected range: ${r}`
    )
  }
  for (const r of outerRadii) {
    assert.ok(r > innerRadii[0] + 2.5, `outer orbit radius should sit beyond inner shell: ${r}`)
  }

  // No two satellites on the inner shell collapse onto the same point
  const inner = dbNode.summaries.slice(0, DEFAULT_MAX_ORBIT_SUMMARIES)
  for (let i = 0; i < inner.length; i += 1) {
    for (let j = i + 1; j < inner.length; j += 1) {
      assert.ok(dist3(inner[i].orbitOffset, inner[j].orbitOffset) > 1.5)
    }
  }
})

test('computeGraphSearchMatches enforces exact tag > tag substring > highest matched-summary count priority', () => {
  const memories: GraphMemoryInput[] = [
    // Exact tag 'Auth' (1 memory)
    { id: 'm1', title: 'Login flow', summary: '登录校验', scope: 'company', tags: ['Auth'] },
    // Substring tag 'OAuth2' (3 memories)
    { id: 'm2', title: 'SSO setup', summary: '单点登录', scope: 'company', tags: ['OAuth2'] },
    { id: 'm3', title: 'PKCE rule', summary: '移动端授权', scope: 'company', tags: ['OAuth2'] },
    { id: 'm4', title: 'Refresh flow', summary: '刷新令牌', scope: 'company', tags: ['OAuth2'] },
    // Summary/title match only under 'Security' (2 memories mentioning Redis) vs 'Cache' (1 memory mentioning Redis)
    { id: 'm5', title: 'Redis ACL policy', summary: 'Redis 权限隔离', scope: 'company', tags: ['Security'] },
    { id: 'm6', title: 'Redis TLS config', summary: 'TLS 加密传输', scope: 'company', tags: ['Security'] },
    { id: 'm7', title: 'Audit logs', summary: '安全审计', scope: 'company', tags: ['Security'] },
    { id: 'm8', title: 'Redis eviction', summary: 'LRU 淘汰策略', scope: 'company', tags: ['Cache'] }
  ]

  const model = buildKnowledgeGraph(memories)

  // Blank query -> empty match
  const blank = computeGraphSearchMatches(model, '   ')
  assert.equal(blank.matchedTagIds.size, 0)
  assert.equal(blank.matchedMemoryIds.size, 0)
  assert.equal(blank.primaryFocusTagId, null)

  // Exact tag 'auth' beats substring 'OAuth2' even though 'OAuth2' has 3 memories
  const exactRes = computeGraphSearchMatches(model, 'AUTH')
  assert.equal(exactRes.primaryFocusTagId, 'company::tag::auth')
  assert.ok(exactRes.matchedTagIds.has('company::tag::auth'))
  assert.ok(exactRes.matchedTagIds.has('company::tag::oauth2'))
  assert.ok(exactRes.matchedMemoryIds.has('m1'))
  assert.ok(exactRes.matchedMemoryIds.has('m2'))

  // Substring tag 'oauth' beats non-tag matches
  const subRes = computeGraphSearchMatches(model, 'oauth')
  assert.equal(subRes.primaryFocusTagId, 'company::tag::oauth2')
  assert.deepEqual([...subRes.matchedTagIds], ['company::tag::oauth2'])

  // Summary/title-only search: 'Security' has 2 Redis matches > 'Cache' has 1 Redis match
  const summaryRes = computeGraphSearchMatches(model, 'redis')
  assert.equal(summaryRes.primaryFocusTagId, 'company::tag::security')
  assert.ok(summaryRes.matchedTagIds.has('company::tag::security'))
  assert.ok(summaryRes.matchedTagIds.has('company::tag::cache'))
  // Must include only memories matching 'redis' (m5, m6, m8), NOT unrelated m7!
  assert.deepEqual([...summaryRes.matchedMemoryIds].sort(), ['m5', 'm6', 'm8'])
})

test('handles 1-cluster, 2-cluster, single-tag, and 200-memory scale graphs cleanly with zero overlaps', () => {
  // Single memory -> 1 cluster centered at origin, single orbit satellite
  const single = buildKnowledgeGraph([
    { id: 'only-1', title: 'Single note', summary: '单条记忆', scope: 'personal', tags: ['Solo'] }
  ])
  assert.equal(single.clusters.length, 1)
  assert.deepEqual(single.clusters[0].center, { x: 0, y: 0, z: 0 })
  assert.deepEqual(single.tagNodes[0].position, { x: 0, y: 0, z: 0 })
  assert.ok(len3(single.tagNodes[0].summaries[0].orbitOffset) >= single.tagNodes[0].radius + 3.5)

  // Two clusters -> balanced separation around origin
  const two = buildKnowledgeGraph([
    { id: 'a1', title: 'A1', scope: 'company', tags: ['Core', 'API'] },
    { id: 'b1', title: 'B1', scope: 'personal', tags: ['API', 'Local'] }
  ])
  assert.equal(two.clusters.length, 2)
  assert.ok(dist3(two.clusters[0].center, two.clusters[1].center) > two.clusters[0].radius + two.clusters[1].radius - 2)

  // 200 memories across 5 clusters (~45 tags) -> fast, finite, zero overlapping spheres
  const large: GraphMemoryInput[] = []
  const tagPool = ['Auth', 'API', 'Cache', 'DB', 'Deploy', 'Metrics', 'Queue', 'Search', 'Billing']
  for (let i = 0; i < 200; i += 1) {
    const bucket = i % 5
    const scope: GraphMemoryInput['scope'] =
      bucket === 0 ? 'company' : bucket === 1 ? 'department' : bucket === 4 ? 'personal' : 'project'
    const t1 = tagPool[i % tagPool.length]
    const t2 = tagPool[(i * 3 + 1) % tagPool.length]
    large.push({
      id: `scale-${String(i).padStart(3, '0')}`,
      title: `Scale knowledge entry ${i}`,
      summary: `规模化知识条目编号 ${i}`,
      scope,
      projectId: bucket === 2 ? 'p-core' : bucket === 3 ? 'p-web' : undefined,
      projectName: bucket === 2 ? '核心服务' : bucket === 3 ? '桌面端' : undefined,
      departmentId: bucket === 1 ? 'd-eng' : undefined,
      departmentName: bucket === 1 ? '研发中心' : undefined,
      tags: i % 19 === 0 ? [] : [t1, t2],
      updatedAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`
    })
  }

  const start = performance.now()
  const model = buildKnowledgeGraph(large)
  const elapsedMs = performance.now() - start

  assert.equal(model.totalMemories, 200)
  assert.equal(model.clusters.length, 5)
  assert.ok(elapsedMs < 500, `expected 200-memory layout under 500ms, took ${elapsedMs.toFixed(1)}ms`)

  for (let i = 0; i < model.tagNodes.length; i += 1) {
    assertFiniteVec3(model.tagNodes[i].position, `scale node ${i}`)
    for (let j = i + 1; j < model.tagNodes.length; j += 1) {
      const a = model.tagNodes[i]
      const b = model.tagNodes[j]
      assert.ok(dist3(a.position, b.position) > a.radius + b.radius)
    }
  }
})

