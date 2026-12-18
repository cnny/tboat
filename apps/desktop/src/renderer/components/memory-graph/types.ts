export type GraphScope = 'personal' | 'project' | 'department' | 'company'

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface GraphMemoryInput {
  id: string
  title: string
  summary?: string | null
  content?: string
  scope: GraphScope
  projectId?: string | null
  projectName?: string | null
  departmentId?: string | null
  departmentName?: string | null
  projectDepartments?: { id: string; name: string }[]
  tags: string[]
  domains?: string[]
  status?: string
  conflictNote?: string | null
  updatedAt?: string
  isPersonal?: boolean
}

export interface GraphMemorySummaryNode {
  id: string
  tagNodeId: string
  scope: GraphScope
  summary: string
  title: string
  tags: string[]
  status?: string
  hasConflict: boolean
  updatedAt?: string
  orbitOffset: Vec3
  isPersonal?: boolean
}

export interface GraphTagNode {
  id: string
  clusterId: string
  scope: GraphScope
  tag: string
  isUntagged: boolean
  memoryCount: number
  position: Vec3
  radius: number
  memoryIds: string[]
  summaries: GraphMemorySummaryNode[]
  hasConflict: boolean
}

export interface GraphTopic {
  id: string
  label: string
  memoryIds: string[]
  tags: GraphTagNode[]
}

export interface Circle {
  x: number
  y: number
  r: number
}

export interface NetworkArea extends Circle {
  id: string
  label: string
  kind: GraphScope | 'topic'
  tags?: GraphTagNode[]
  parents: string[]
  memoryIds: string[]
  color: number
}

export interface NetworkPoint {
  summary: GraphMemorySummaryNode
  x: number
  y: number
  topics: string[]
  tags: GraphTagNode[]
}

export interface NetworkOverlap extends Circle {
  id: string
  a: NetworkArea
  b: NetworkArea
  terms: string[]
  memoryIds: string[]
}

export interface KnowledgeNetwork {
  root: NetworkArea
  areas: NetworkArea[]
  overlaps: NetworkOverlap[]
  points: NetworkPoint[]
}

export interface GraphCluster {
  topics: GraphTopic[]
  id: string
  scope: GraphScope
  label: string
  sublabel?: string
  center: Vec3
  radius: number
  tagCount: number
  memoryCount: number
}

export interface GraphEdge {
  id: string
  source: string
  target: string
  weight: number
  crossCluster: boolean
  kind: 'cooccurrence' | 'shared_tag'
}

export interface KnowledgeGraphModel {
  network?: KnowledgeNetwork
  clusters: GraphCluster[]
  tagNodes: GraphTagNode[]
  edges: GraphEdge[]
  totalMemories: number
  totalTags: number
  boundsRadius: number
}

export interface GraphSearchMatch {
  matchedTagIds: Set<string>
  matchedMemoryIds: Set<string>
  primaryFocusTagId: string | null
}

export interface BuildKnowledgeGraphOptions {
  scopeLabels?: Partial<Record<GraphScope, string>>
  untaggedLabel?: string
  maxEdgesPerNode?: number
  maxOrbitSummaries?: number
  layoutIterations?: number
}

export interface MemoryNetworkLabels {
  hint: string
  resetView: string
  zoomIn: string
  zoomOut: string
  sharedTopics: string
  topicLabel: string
  backToOverview: string
  clustersCount: string
  related: string
  tagLabel: string
  memoryLabel: string
  close: string
  noResults: string
  emptyTitle: string
  emptyDesc: string
  scopeCompany: string
  scopeDepartment: string
  scopeProject: string
  scopePersonal: string
  untagged: string
  allSummariesTitle: string
  openDetail: string
  memoriesCount: string
}

export interface MemoryNetworkProps {
  memories: GraphMemoryInput[]
  searchQuery?: string
  overlayOpen?: boolean
  onCloseDetail?: () => void
  onSelectMemory: (memoryId: string) => void
  labels: MemoryNetworkLabels
}
