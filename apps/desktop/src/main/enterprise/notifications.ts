import {
  CURRENT_PROTOCOL_VERSION,
  WsNotificationEventSchema,
  buildServerEndpoint,
  normalizeServerBaseUrl,
  type MarkAllNotificationsReadResponse,
  type MarkNotificationReadResponse,
  type NotificationListResponse,
  type RequirementSyncResponse,
  type WsNotificationEvent
} from '@tboat/protocol'
import type {
  EnterpriseNotificationEvent,
  EnterpriseNotificationStatus
} from '../../shared/types.js'

export type SyncReason =
  | 'startup'
  | 'login'
  | 'switch_team'
  | 'ws_reconnect'
  | 'window_focus'
  | 'manual'

export interface NotificationClientConfig {
  serverUrl: string | null
  token: string | null
  teamId: string | null
  reason?: SyncReason
}

export interface NotificationWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void
}

type KnowledgeResource = Extract<WsNotificationEvent, { type: 'knowledge_changed' }>['resource']

export interface EnterpriseNotificationClientOptions {
  onEvent: (event: EnterpriseNotificationEvent) => void
  onKnowledgeChanged?: (teamId: string, resource: KnowledgeResource, urgent?: boolean) => void
  onSessionRevoked?: (teamId: string, reason?: string) => void
  onAuthFailure?: (teamId: string | null, code?: number, reason?: string) => void
  onServerOutage?: (reason: string) => void
  onServerRecovered?: () => void
  getLocale?: () => string
  clientVersion?: string
  webSocketFactory?: (url: string) => NotificationWebSocketLike
  fetchFn?: typeof fetch
  requestTimeoutMs?: number
  heartbeatIntervalMs?: number
  pongTimeoutMs?: number
  baseReconnectMs?: number
  maxReconnectMs?: number
  focusSyncThrottleMs?: number
}

const WS_OPEN = 1

function normalizeNotificationServerUrl(httpUrl: string): string {
  const trimmed = httpUrl.trim()
  if (!trimmed) return ''
  try {
    return normalizeServerBaseUrl(trimmed).baseUrl
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

function toWsBaseUrl(httpUrl: string): string {
  const normalized = normalizeNotificationServerUrl(httpUrl)
  if (/^https:\/\//i.test(normalized)) {
    return `wss://${normalized.slice('https://'.length)}`
  }
  if (/^http:\/\//i.test(normalized)) {
    return `ws://${normalized.slice('http://'.length)}`
  }
  return normalized
}

export class EnterpriseNotificationClient {
  private readonly onEvent: (event: EnterpriseNotificationEvent) => void
  private readonly onKnowledgeChanged: EnterpriseNotificationClientOptions['onKnowledgeChanged']
  private readonly onSessionRevoked: EnterpriseNotificationClientOptions['onSessionRevoked']
  private readonly onAuthFailure: EnterpriseNotificationClientOptions['onAuthFailure']
  private readonly onServerOutage: EnterpriseNotificationClientOptions['onServerOutage']
  private readonly onServerRecovered: EnterpriseNotificationClientOptions['onServerRecovered']
  private pendingKnowledge: KnowledgeResource | null = null
  private pendingKnowledgeUrgent = false
  private knowledgeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly getLocale: () => string
  private readonly clientVersion: string
  private readonly webSocketFactory: (url: string) => NotificationWebSocketLike
  private readonly fetchFn: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly pongTimeoutMs: number
  private readonly baseReconnectMs: number
  private readonly maxReconnectMs: number
  private readonly focusSyncThrottleMs: number

  private serverUrl: string | null = null
  private token: string | null = null
  private teamId: string | null = null

  private ws: NotificationWebSocketLike | null = null
  private readonly localBotReplies = new Set<string>()
  private readonly remoteBotReplies = new Set<string>()
  private connected = false
  private connecting = false
  private hasConnectedOnce = false
  private suppressNextOpenReconnectSync = false
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  private lastSyncAt: string | null = null
  private lastConnectedAt: string | null = null
  private lastError: string | null = null
  private lastFocusSyncMs = 0

  constructor(options: EnterpriseNotificationClientOptions) {
    this.onEvent = options.onEvent
    this.onKnowledgeChanged = options.onKnowledgeChanged
    this.onSessionRevoked = options.onSessionRevoked
    this.onAuthFailure = options.onAuthFailure
    this.onServerOutage = options.onServerOutage
    this.onServerRecovered = options.onServerRecovered
    this.getLocale = options.getLocale ?? (() => 'en')
    this.clientVersion = options.clientVersion ?? '0.1.0'
    this.webSocketFactory =
      options.webSocketFactory ?? ((url: string) => new WebSocket(url) as unknown as NotificationWebSocketLike)
    this.fetchFn = options.fetchFn ?? fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000
    this.pongTimeoutMs = options.pongTimeoutMs ?? 10_000
    this.baseReconnectMs = options.baseReconnectMs ?? 1_000
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000
    this.focusSyncThrottleMs = options.focusSyncThrottleMs ?? 3_000
  }

  public beginBotReply(replyToMessageId: string): () => void {
    const send = (running: boolean) => {
      if (this.ws) this.safeSend(this.ws, { type: 'requirement_bot_activity', replyToMessageId, running })
      this.emitStatus()
    }
    this.localBotReplies.add(replyToMessageId)
    send(true)
    return () => {
      if (this.localBotReplies.delete(replyToMessageId)) send(false)
    }
  }

  public getStatus(): EnterpriseNotificationStatus {
    return {
      activeBotReplyIds: [...this.localBotReplies, ...this.remoteBotReplies],
      connected: this.connected,
      connecting: this.connecting,
      teamId: this.teamId,
      lastSyncAt: this.lastSyncAt,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError
    }
  }

  private emitStatus(): void {
    this.onEvent({
      kind: 'status_changed',
      status: this.getStatus()
    })
  }

  public configure(cfg: NotificationClientConfig): void {
    if (this.disposed) return
    const nextServer = cfg.serverUrl?.trim()
      ? normalizeNotificationServerUrl(cfg.serverUrl)
      : null
    const nextToken = cfg.token?.trim() || null
    const nextTeam = cfg.teamId?.trim() || null

    const changed =
      nextServer !== this.serverUrl || nextToken !== this.token || nextTeam !== this.teamId
    if (changed) this.localBotReplies.clear()

    this.serverUrl = nextServer
    this.token = nextToken
    this.teamId = nextTeam

    if (!this.serverUrl || !this.token || !this.teamId) {
      this.disconnect()
      return
    }

    if (changed || (!this.connected && !this.connecting)) {
      this.teardownSocketOnly()
      this.reconnectAttempt = 0
      this.hasConnectedOnce = false
      this.connectSocket()
    }

    const reason = cfg.reason ?? 'startup'
    void this.runFullSync(reason)
  }

  public reconnect(): EnterpriseNotificationStatus {
    if (this.disposed) return this.getStatus()
    if (!this.serverUrl || !this.token || !this.teamId) {
      this.disconnect()
      return this.getStatus()
    }
    this.teardownSocketOnly()
    this.reconnectAttempt = 0
    this.suppressNextOpenReconnectSync = true
    this.connectSocket()
    void this.runFullSync('ws_reconnect')
    return this.getStatus()
  }

  public handleWindowFocus(): void {
    if (this.disposed || !this.serverUrl || !this.token || !this.teamId) return
    const now = Date.now()
    if (now - this.lastFocusSyncMs < this.focusSyncThrottleMs) return
    this.lastFocusSyncMs = now

    if (!this.connected && !this.connecting) {
      this.reconnectAttempt = 0
      this.connectSocket()
    }
    void this.runFullSync('window_focus')
  }

  public disconnect(): void {
    this.localBotReplies.clear()
    this.teardownSocketOnly()
    this.token = null
    this.teamId = null
    this.hasConnectedOnce = false
    this.reconnectAttempt = 0
    this.emitStatus()
  }

  public dispose(): void {
    this.disposed = true
    this.teardownSocketOnly()
  }

  private clearPongTimer(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private teardownSocketOnly(): void {
    this.remoteBotReplies.clear()
    this.connected = false
    this.connecting = false
    this.suppressNextOpenReconnectSync = false
    if (this.knowledgeTimer) clearTimeout(this.knowledgeTimer)
    this.knowledgeTimer = null
    this.pendingKnowledge = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.clearPongTimer()
    const existing = this.ws
    this.ws = null
    if (existing) {
      try {
        existing.close(1000, 'client_reset')
      } catch {
        // ignore close failures
      }
    }
  }

  private connectSocket(): void {
    if (this.disposed || !this.serverUrl || !this.token || !this.teamId) return
    if (this.connecting) return

    const wsBase = toWsBaseUrl(this.serverUrl)
    const wsUrl = buildServerEndpoint(
      wsBase,
      `/api/v1/ws/notifications?token=${encodeURIComponent(this.token)}&teamId=${encodeURIComponent(this.teamId)}`
    )

    this.connecting = true
    this.lastError = null
    this.emitStatus()

    let socket: NotificationWebSocketLike
    try {
      socket = this.webSocketFactory(wsUrl)
    } catch (err) {
      this.connecting = false
      this.connected = false
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitStatus()
      this.scheduleReconnect()
      return
    }

    this.ws = socket
    let revocationDispatched = false

    socket.addEventListener('open', () => {
      if (this.ws !== socket || this.disposed) return
      const isReconnect = this.hasConnectedOnce || this.reconnectAttempt > 0
      const skipOpenSync = this.suppressNextOpenReconnectSync
      this.suppressNextOpenReconnectSync = false
      this.hasConnectedOnce = true
      this.connecting = false
      this.connected = true
      this.reconnectAttempt = 0
      this.lastConnectedAt = new Date().toISOString()
      this.lastError = null
      this.emitStatus()
      this.onServerRecovered?.()

      if (this.teamId) {
        this.safeSend(socket, { type: 'subscribe', teamId: this.teamId })
      }
      for (const replyToMessageId of this.localBotReplies) {
        this.safeSend(socket, { type: 'requirement_bot_activity', replyToMessageId, running: true })
      }
      this.startHeartbeat(socket)

      if (isReconnect) {
        if (this.teamId) this.onKnowledgeChanged?.(this.teamId, 'both')
        if (!skipOpenSync) {
          void this.runFullSync('ws_reconnect')
        }
      }
    })

    socket.addEventListener('message', (evt: unknown) => {
      if (this.ws !== socket || this.disposed) return
      this.clearPongTimer()
      const rawData = (evt as { data?: unknown })?.data
      const text =
        typeof rawData === 'string'
          ? rawData
          : rawData instanceof ArrayBuffer
            ? new TextDecoder().decode(rawData)
            : Buffer.isBuffer(rawData)
              ? rawData.toString('utf8')
              : ''
      if (!text) return
      try {
        const parsed = JSON.parse(text)
        const validated = WsNotificationEventSchema.safeParse(parsed)
        if (!validated.success) {
          console.warn(
            '[TBoat][notifications] Dropping invalid WS notification frame:',
            validated.error.issues
          )
          return
        }
        if (validated.data.type === 'pong') return
        if (validated.data.type === 'session_revoked') {
          if (!revocationDispatched) {
            revocationDispatched = true
            const revokedTeamId = validated.data.teamId
            const revokedReason = validated.data.reason
            this.ws = null
            this.teardownSocketOnly()
            this.emitStatus()
            this.onSessionRevoked?.(revokedTeamId, revokedReason)
          }
          return
        }
        if (validated.data.type === 'requirement_bot_activity') {
          const { teamId, replyToMessageId, running } = validated.data
          if (teamId !== this.teamId) return
          if (running) this.remoteBotReplies.add(replyToMessageId)
          else this.remoteBotReplies.delete(replyToMessageId)
          this.emitStatus()
          return
        }
        if (validated.data.type === 'knowledge_changed') {
          const { teamId, resource, urgent } = validated.data
          if (teamId !== this.teamId || !this.onKnowledgeChanged) return
          // A single publication can change several resources. Bound the batch
          // window so a continuous stream cannot postpone synchronization.
          this.pendingKnowledge = this.pendingKnowledge && this.pendingKnowledge !== resource ? 'both' : resource
          if (urgent) this.pendingKnowledgeUrgent = true
          if (!this.knowledgeTimer) {
            this.knowledgeTimer = setTimeout(() => {
              const pending = this.pendingKnowledge
              const isUrgent = this.pendingKnowledgeUrgent
              this.knowledgeTimer = null
              this.pendingKnowledge = null
              this.pendingKnowledgeUrgent = false
              if (pending && this.ws === socket && !this.disposed) {
                this.onKnowledgeChanged?.(teamId, pending, isUrgent)
              }
            }, 80)
            this.knowledgeTimer.unref?.()
          }
          return
        }
        this.onEvent({
          kind: 'ws_event',
          event: validated.data
        })
      } catch {
        // ignore malformed frames
      }
    })

    socket.addEventListener('error', (evt: unknown) => {
      if (this.ws !== socket || this.disposed) return
      const message =
        (evt as { message?: string; error?: { message?: string } })?.message ||
        (evt as { error?: { message?: string } })?.error?.message ||
        'WebSocket error'
      this.lastError = message
      this.emitStatus()
    })

    socket.addEventListener('close', (evt: unknown) => {
      if (this.ws !== socket) return
      const closeCode =
        typeof (evt as { code?: unknown })?.code === 'number'
          ? (evt as { code: number }).code
          : undefined
      const closeReason =
        typeof (evt as { reason?: unknown })?.reason === 'string'
          ? (evt as { reason: string }).reason.trim()
          : ''
      const prevError = this.lastError
      const isRevocationClose =
        closeCode === 4403 ||
        closeCode === 4003 ||
        /revoked|disabled/i.test(closeReason) ||
        (typeof prevError === 'string' && /revoked|disabled/i.test(prevError))
      const isAuthFailure =
        isRevocationClose ||
        closeCode === 4401 ||
        closeCode === 4001 ||
        closeCode === 1008 ||
        /\b(401|403|unauthorized|forbidden)\b|invalid or expired token/i.test(closeReason) ||
        (typeof prevError === 'string' &&
          /\b(401|403|unauthorized|forbidden)\b|invalid or expired token/i.test(prevError))
      const activeTeamId = this.teamId

      this.ws = null
      this.teardownSocketOnly()
      if (isAuthFailure) {
        this.lastError =
          closeReason ||
          prevError ||
          `WebSocket authentication failed (code ${closeCode ?? 'unknown'})`
        this.emitStatus()
        if (isRevocationClose && !revocationDispatched && activeTeamId) {
          revocationDispatched = true
          this.onSessionRevoked?.(activeTeamId, closeReason || undefined)
        } else if (!revocationDispatched) {
          this.onAuthFailure?.(activeTeamId, closeCode, closeReason || undefined)
        }
        return
      }
      this.emitStatus()
      if (!this.disposed && this.serverUrl && this.token && this.teamId) {
        this.scheduleReconnect()
      }
    })
  }

  private startHeartbeat(socket: NotificationWebSocketLike): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.clearPongTimer()
    this.pingTimer = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WS_OPEN) return
      this.safeSend(socket, { type: 'ping' })
      if (this.pongTimeoutMs > 0 && !this.pongTimer) {
        this.pongTimer = setTimeout(() => {
          this.pongTimer = null
          if (this.ws !== socket || this.disposed) return
          this.lastError = 'WebSocket heartbeat timeout (pong not received)'
          this.ws = null
          this.teardownSocketOnly()
          try {
            socket.close(4000, 'pong_timeout')
          } catch {
            // ignore close failures
          }
          this.emitStatus()
          if (!this.disposed && this.serverUrl && this.token && this.teamId) {
            this.scheduleReconnect()
          }
        }, this.pongTimeoutMs)
        this.pongTimer.unref?.()
      }
    }, this.heartbeatIntervalMs)
    this.pingTimer.unref?.()
  }

  private safeSend(socket: NotificationWebSocketLike, payload: unknown): void {
    try {
      if (socket.readyState === WS_OPEN) {
        socket.send(JSON.stringify(payload))
      }
    } catch {
      // ignore send failures
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return
    this.suppressNextOpenReconnectSync = false
    const attempt = this.reconnectAttempt
    this.reconnectAttempt = Math.min(attempt + 1, 10)
    const expDelay = Math.min(this.maxReconnectMs, this.baseReconnectMs * Math.pow(2, attempt))
    const jitter = Math.floor(Math.random() * 450)
    const delay = expDelay + jitter
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.disposed && this.serverUrl && this.token && this.teamId) {
        this.connectSocket()
      }
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private async runFullSync(reason: SyncReason): Promise<void> {
    await Promise.allSettled([
      this.syncRequirements({ reason }),
      this.fetchNotifications({ limit: 50 })
    ])
  }

  private async apiJson<T>(
    method: 'GET' | 'POST',
    relPath: string,
    body?: unknown
  ): Promise<{ ok: boolean; data?: T; error?: string }> {
    if (!this.serverUrl || !this.token) {
      return { ok: false, error: 'Not signed in to Enterprise workspace' }
    }
    const url = buildServerEndpoint(this.serverUrl, relPath)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
      'Accept-Language': this.getLocale(),
      'X-TBoat-Protocol-Version': String(CURRENT_PROTOCOL_VERSION),
      'X-TBoat-Client-Version': this.clientVersion
    }
    if (this.teamId) headers['x-team-id'] = this.teamId
    const controller = new AbortController()
    const timeoutHandle =
      this.requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(new Error('Request timed out')), this.requestTimeoutMs)
        : null
    timeoutHandle?.unref?.()
    const init: RequestInit = { method, headers, signal: controller.signal }
    if (body !== undefined && method !== 'GET') {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    try {
      const res = await this.fetchFn(url, init)
      const text = await res.text()
      let data: unknown = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch {
          data = { message: text }
        }
      }
      if (!res.ok) {
        const msg =
          (data as { message?: string; error?: string } | null)?.message ||
          (data as { error?: string } | null)?.error ||
          `HTTP ${res.status}`
        if (
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          (res.status >= 520 && res.status <= 524)
        ) {
          this.onServerOutage?.(msg)
        }
        return { ok: false, error: msg }
      }
      this.onServerRecovered?.()
      return { ok: true, data: data as T }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.onServerOutage?.(msg)
      return { ok: false, error: msg }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  public async syncRequirements(options?: {
    sprintId?: string
    since?: string
    includeArchived?: boolean
    reason?: SyncReason
    emitEvent?: boolean
  }): Promise<{ ok: boolean; data?: RequirementSyncResponse; error?: string }> {
    if (!this.teamId) {
      return { ok: false, error: 'No active team selected' }
    }
    const qs = new URLSearchParams()
    if (options?.sprintId) qs.set('sprintId', options.sprintId)
    if (options?.since) qs.set('since', options.since)
    if (options?.includeArchived) qs.set('includeArchived', 'true')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await this.apiJson<RequirementSyncResponse>(
      'GET',
      `/api/v1/teams/${encodeURIComponent(this.teamId)}/requirements/sync${suffix}`
    )
    if (res.ok && res.data) {
      this.lastSyncAt = res.data.syncedAt || new Date().toISOString()
      if (options?.emitEvent !== false) {
        this.onEvent({
          kind: 'sync_completed',
          sync: res.data,
          reason: options?.reason ?? 'manual'
        })
      }
      this.emitStatus()
    }
    return res
  }

  public async fetchNotifications(options?: {
    unreadOnly?: boolean
    since?: string
    limit?: number
    emitEvent?: boolean
  }): Promise<{ ok: boolean; data?: NotificationListResponse; error?: string }> {
    if (!this.teamId) {
      return { ok: false, error: 'No active team selected' }
    }
    const qs = new URLSearchParams()
    qs.set('teamId', this.teamId)
    if (options?.unreadOnly) qs.set('unreadOnly', 'true')
    if (options?.since) qs.set('since', options.since)
    if (typeof options?.limit === 'number') qs.set('limit', String(options.limit))
    const res = await this.apiJson<NotificationListResponse>(
      'GET',
      `/api/v1/notifications?${qs.toString()}`
    )
    if (res.ok && res.data && options?.emitEvent !== false) {
      this.onEvent({
        kind: 'notifications_updated',
        notifications: res.data.notifications,
        unreadCount: res.data.unreadCount
      })
    }
    return res
  }

  public async markRead(
    id: string
  ): Promise<{ ok: boolean; data?: MarkNotificationReadResponse; error?: string }> {
    return this.apiJson<MarkNotificationReadResponse>(
      'POST',
      `/api/v1/notifications/${encodeURIComponent(id)}/read`
    )
  }

  public async markAllRead(): Promise<{
    ok: boolean
    data?: MarkAllNotificationsReadResponse
    error?: string
  }> {
    return this.apiJson<MarkAllNotificationsReadResponse>('POST', '/api/v1/notifications/read-all', {
      teamId: this.teamId ?? undefined
    })
  }
}
