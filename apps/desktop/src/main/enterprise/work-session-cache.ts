import { WorkKnowledgeSchema, type WorkKnowledge } from '@tboat/protocol'
import type { LocalSession, TboatMcpEnv } from '../../shared/types.js'

export interface WorkSessionBindingInput {
  sessionId: string
  workspacePath?: string | null
  workspaceGitRemote?: string | null
  additionalWorkspaceGitRemotes?: Array<{ gitRemote: string; name?: string | null }>
  projectId?: string | null
  departmentId?: string | null
  requirementId?: string | null
  groupSessionId?: string | null
  nodeId?: string | null
}

export interface CachedWorkSessionToken {
  bindingKey: string
  nodeToken: string
  expiresAt: number
  work?: WorkKnowledge
  env: TboatMcpEnv
}

export interface WorkSessionRequestPayload {
  nodeId: string
  localSessionId: string
  agentKind: LocalSession['agentType']
  knowledgeDomain: string | null
  projectId: string | null
  workspaceGitRemote?: string
  workspaceName?: string
  additionalWorkspaceGitRemotes?: Array<{ gitRemote: string; name?: string }>
  departmentId: string | null
  groupSessionId: string | null
  requirementId: string | null
  inferredDomain?: string | null
}

export interface WorkSessionFetchResult {
  ok: boolean
  data?: {
    token: string
    expiresIn: number
    knowledge?: unknown
  } | null
}

const DEFAULT_REFRESH_MARGIN_MS = 60_000
const MAX_CACHED_WORK_SESSIONS = 500

export function buildWorkSessionBindingKey(input: WorkSessionBindingInput): string {
  const extraRemotes = (input.additionalWorkspaceGitRemotes ?? [])
    .map((r) => r.gitRemote)
    .filter(Boolean)
    .sort()
  return JSON.stringify([
    input.sessionId,
    input.workspacePath ?? null,
    input.workspaceGitRemote ?? null,
    extraRemotes.length > 0 ? extraRemotes : null,
    input.projectId ?? null,
    input.departmentId ?? null,
    input.requirementId ?? null,
    input.groupSessionId ?? null,
    input.nodeId ?? null
  ])
}

function sessionCacheKeyOf(sessionOrId: LocalSession | string): string {
  return typeof sessionOrId === 'string' ? sessionOrId : sessionOrId.id
}

/**
 * Per-session frozen MCP work-session token cache keyed by `session.id` (immune to
 * `structuredClone` returned by `LocalAgentEngine.getSession()`!).
 *
 * Checks cached `(sessionId, workspacePath, projectId, departmentId, requirementId, groupSessionId, nodeId, nodeToken)`
 * BEFORE issuing `POST /api/v1/mcp/work-session`. On Turn 2+, returns the cached `env`
 * synchronously (0ms, zero HTTP round-trip, zero `runtimeFingerprintOf` respawn) while the
 * 24h token has > 60s remaining TTL.
 */
export class WorkSessionTokenCache {
  private readonly cache = new Map<string, CachedWorkSessionToken>()
  private readonly now: () => number
  private readonly refreshMarginMs: number

  constructor(options?: { now?: () => number; refreshMarginMs?: number }) {
    this.now = options?.now ?? (() => Date.now())
    this.refreshMarginMs = options?.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS
  }

  public getWork(session: LocalSession | string): WorkKnowledge | undefined {
    return this.cache.get(sessionCacheKeyOf(session))?.work
  }

  public getCached(session: LocalSession | string): CachedWorkSessionToken | undefined {
    return this.cache.get(sessionCacheKeyOf(session))
  }

  public invalidate(session: LocalSession | string): void {
    this.cache.delete(sessionCacheKeyOf(session))
  }

  public clear(): void {
    this.cache.clear()
  }

  public async resolve(options: {
    session: LocalSession
    baseEnv: TboatMcpEnv | null
    body: Omit<WorkSessionRequestPayload, 'inferredDomain'> | null
    inferredDomain?: string | null
    isStillCurrent: () => boolean
    requestWorkSession: (payload: WorkSessionRequestPayload) => Promise<WorkSessionFetchResult>
  }): Promise<TboatMcpEnv | null> {
    const { session, baseEnv, body, inferredDomain, isStillCurrent, requestWorkSession } = options
    if (!baseEnv || !body) return null

    const cacheKey = session.id
    const bindingKey = buildWorkSessionBindingKey({
      sessionId: session.id,
      workspacePath: session.workspacePath ?? null,
      workspaceGitRemote: body.workspaceGitRemote ?? null,
      additionalWorkspaceGitRemotes: body.additionalWorkspaceGitRemotes,
      projectId: body.projectId ?? null,
      departmentId: body.departmentId ?? null,
      requirementId: body.requirementId ?? null,
      groupSessionId: body.groupSessionId ?? null,
      nodeId: body.nodeId
    })

    // Check cache BEFORE any network call: Turn 2+ stays frozen (0ms, no respawn).
    const existing = this.cache.get(cacheKey)
    if (
      existing &&
      existing.nodeToken === baseEnv.TBOAT_MCP_TOKEN &&
      existing.bindingKey === bindingKey &&
      existing.env.TBOAT_MCP_URL === baseEnv.TBOAT_MCP_URL &&
      existing.expiresAt > this.now() + this.refreshMarginMs
    ) {
      return existing.env
    }

    const res = await requestWorkSession({ ...body, inferredDomain })
    if (!res.ok || !res.data?.token || !isStillCurrent()) return null

    const work = WorkKnowledgeSchema.safeParse(res.data.knowledge).data
    const env: TboatMcpEnv = {
      TBOAT_MCP_URL: baseEnv.TBOAT_MCP_URL,
      TBOAT_MCP_TOKEN: res.data.token
    }
    const expiresInSec =
      typeof res.data.expiresIn === 'number' && Number.isFinite(res.data.expiresIn) && res.data.expiresIn > 0
        ? res.data.expiresIn
        : 86_400

    this.cache.delete(cacheKey)
    this.cache.set(cacheKey, {
      bindingKey,
      nodeToken: baseEnv.TBOAT_MCP_TOKEN,
      expiresAt: this.now() + expiresInSec * 1000,
      work,
      env
    })
    if (this.cache.size > MAX_CACHED_WORK_SESSIONS) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey) this.cache.delete(oldestKey)
    }
    return env
  }
}
