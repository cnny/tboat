import type { FileChangeRecord } from './types.js'

export type ReviewArea = 'working' | 'staged' | 'branch'

export interface ReviewFile extends FileChangeRecord {
  area: ReviewArea
  untracked?: boolean
  conflict?: boolean
  // Index mode and object ID from Git's porcelain v2, including for deleted entries.
  indexEntry?: string
}

export interface ReviewRepository {
  head: string | null
  bases: string[]
  base?: string
  upstream?: string
  ahead?: number
  behind?: number
  github?: string
  hasOrigin: boolean
  pushTarget?: string
}

export interface ReviewFileInput {
  projectId?: string
  path: string
  area: ReviewArea
  base?: string
}

export interface ReviewDiff {
  patch: string
  version: string
}

export interface ReviewAction extends ReviewFileInput {
  action: 'stage' | 'unstage' | 'discard'
  version: string
  hunk?: number
}

export interface ReviewRemoteInput {
  projectId?: string
  action: 'push' | 'checks'
  branch: string
  head: string
  target: string
}

export interface ReviewRemoteResult {
  url?: string
  state?: string
  checks?: { name: string; state: string }[]
  reviews?: string[]
}
