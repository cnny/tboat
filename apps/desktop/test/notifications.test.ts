import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  deriveMyRequirementPerspective,
  type Requirement,
  type RequirementNotification
} from '@tboat/protocol'
import { EnterpriseSseClient } from '../src/main/enterprise/bridge.js'
import {
  EnterpriseNotificationClient,
  type NotificationWebSocketLike
} from '../src/main/enterprise/notifications.js'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import type { EnterpriseNotificationEvent, TboatSessionEventPayload } from '../src/shared/types.js'

class FakeWebSocket implements NotificationWebSocketLike {
  public readyState = 0
  public readonly sent: string[] = []
  public readonly closeCalls: Array<{ code?: number; reason?: string }> = []
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
  public readonly url: string

  constructor(url: string) {
    this.url = url
  }

  public addEventListener(type: string, listener: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  public send(data: string): void {
    this.sent.push(data)
  }

  public close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
    this.emit('close', { code, reason })
  }

  public closeWithoutEvent(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  public open(): void {
    this.readyState = 1
    this.emit('open', {})
  }

  public receiveJson(obj: unknown): void {
    this.emit('message', { data: JSON.stringify(obj) })
  }

  public emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev)
    }
  }
}

test('EnterpriseNotificationClient runs proactive sync on startup/focus/reconnect and dispatches real-time WS events', async () => {
  const events: EnterpriseNotificationEvent[] = []
  const sockets: FakeWebSocket[] = []
  const fetchedUrls: string[] = []

  const now = new Date().toISOString()
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url.includes('/requirements/sync')) {
      return new Response(
        JSON.stringify({
          syncedAt: now,
          activeSprint: null,
          sprints: [],
          requirements: [],
          myRequirements: [],
          unreadNotifications: [],
          unreadCount: 2
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/api/v1/notifications')) {
      return new Response(
        JSON.stringify({
          notifications: [],
          unreadCount: 2,
          syncedAt: now
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const client = new EnterpriseNotificationClient({
    onEvent: (ev) => events.push(ev),
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    fetchFn: mockFetch,
    heartbeatIntervalMs: 60_000,
    baseReconnectMs: 25,
    maxReconnectMs: 100,
    focusSyncThrottleMs: 10
  })

  try {
    // 1. Startup configure opens WS + proactively calls /requirements/sync and /notifications
    client.configure({
      serverUrl: 'https://enterprise.tboat.local',
      token: 'tok-abc',
      teamId: 'team-1',
      reason: 'startup'
    })

    assert.equal(sockets.length, 1)
    assert.equal(
      sockets[0]!.url,
      'wss://enterprise.tboat.local/api/v1/ws/notifications?token=tok-abc&teamId=team-1'
    )

    sockets[0]!.open()
    assert.equal(client.getStatus().connected, true)
    assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), { type: 'subscribe', teamId: 'team-1' })

    // Allow initial async sync promises to flush
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(fetchedUrls.some((u) => u.includes('/api/v1/teams/team-1/requirements/sync')))
    assert.ok(fetchedUrls.some((u) => u.includes('/api/v1/notifications?teamId=team-1')))
    assert.ok(events.some((e) => e.kind === 'sync_completed' && e.reason === 'startup'))

    // 2. Real-time WS push notification_created & requirement_updated
    sockets[0]!.receiveJson({
      type: 'notification_created',
      unreadCount: 3,
      notification: {
        id: 'notif-1',
        teamId: 'team-1',
        recipientUserId: 'user-2',
        kind: 'handoff_received',
        title: 'Received handoff for REQ-42',
        body: 'Backend API is ready',
        requirementId: 'req-42',
        requirementCode: 'REQ-42',
        stageId: 'stage-fe',
        stageName: 'Frontend',
        actionStatus: 'none',
        payload: {},
        createdAt: now
      }
    })
    sockets[0]!.receiveJson({
      type: 'requirement_updated',
      teamId: 'team-1',
      requirementId: 'req-42',
      action: 'handoff_submitted',
      updatedAt: now
    })

    const wsEvents = events.filter((e) => e.kind === 'ws_event')
    assert.equal(wsEvents.length, 2)
    assert.equal(wsEvents[0]!.kind === 'ws_event' && wsEvents[0]!.event.type, 'notification_created')
    assert.equal(wsEvents[1]!.kind === 'ws_event' && wsEvents[1]!.event.type, 'requirement_updated')

    // 3. Window focus triggers proactive resync (zero missed tasks)
    const countBeforeFocus = fetchedUrls.length
    await new Promise((r) => setTimeout(r, 20))
    client.handleWindowFocus()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(fetchedUrls.length > countBeforeFocus)
    assert.ok(events.some((e) => e.kind === 'sync_completed' && e.reason === 'window_focus'))

    // 4. Socket drop triggers automatic reconnect + ws_reconnect resync
    sockets[0]!.close()
    assert.equal(client.getStatus().connected, false)
    await new Promise((r) => setTimeout(r, 550))
    assert.ok(sockets.length >= 2)
    sockets[sockets.length - 1]!.open()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(events.some((e) => e.kind === 'sync_completed' && e.reason === 'ws_reconnect'))
  } finally {
    client.dispose()
  }
})

test('contract_change notifications preserve actionStatus across WS/sync/read-all and drive closed-loop perspective', async () => {
  const events: EnterpriseNotificationEvent[] = []
  const sockets: FakeWebSocket[] = []
  const now = new Date().toISOString()

  const completedRequirement: Requirement = {
    id: 'req-99',
    teamId: 'team-1',
    sprintId: null,
    code: 'REQ-99',
    title: 'Points mall ledger API & UI',
    prdContent: 'Support points redemption',
    prdLinks: [],
    boardStatus: 'done',
    priority: 'high',
    ownerUserId: 'user-be',
    ownerDisplayName: 'Backend Dev',
    departmentId: null,
    groupSessionId: null,
    position: 0,
    stages: [
      {
        id: 'stage-be',
        requirementId: 'req-99',
        teamId: 'team-1',
        name: '后端',
        position: 0,
        stepIndex: 0,
        status: 'done',
        assigneeUserId: 'user-be',
        assigneeDisplayName: 'Backend Dev',
        mandatorySkillIds: [],
        handoffPromptHint: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'stage-fe',
        requirementId: 'req-99',
        teamId: 'team-1',
        name: '前端',
        position: 1,
        stepIndex: 1,
        status: 'done',
        assigneeUserId: 'user-fe',
        assigneeDisplayName: 'Frontend Dev',
        mandatorySkillIds: [],
        handoffPromptHint: null,
        createdAt: now,
        updatedAt: now
      }
    ],
    latestHandoffs: [],
    createdByUserId: 'user-be',
    createdAt: now,
    updatedAt: now
  }

  // Even after markAllRead sets readAt, actionStatus remains 'pending' until apply/ignore
  const pendingChangeAfterReadAll: RequirementNotification = {
    id: 'notif-change-1',
    teamId: 'team-1',
    recipientUserId: 'user-fe',
    actorUserId: 'user-be',
    actorDisplayName: 'Backend Dev',
    requirementId: 'req-99',
    requirementCode: 'REQ-99',
    requirementTitle: completedRequirement.title,
    stageId: 'stage-fe',
    stageName: '前端',
    handoffId: 'hoff-change-2',
    kind: 'contract_change',
    title: 'Contract change from 后端 (v2)',
    body: 'Renamed field pointsBalance -> availablePoints',
    payload: {
      fromStageId: 'stage-be',
      fromStageName: '后端',
      toStageId: 'stage-fe',
      toStageName: '前端',
      version: 2,
      markdownContent: '### Breaking Change\n- `pointsBalance` -> `availablePoints`',
      handoffKind: 'contract_change'
    },
    actionStatus: 'pending',
    actedAt: null,
    readAt: now,
    createdAt: now
  }

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/requirements/sync')) {
      return new Response(
        JSON.stringify({
          syncedAt: now,
          activeSprint: null,
          sprints: [],
          requirements: [completedRequirement],
          myRequirements: [completedRequirement],
          unreadNotifications: [pendingChangeAfterReadAll],
          unreadCount: 0
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/api/v1/notifications')) {
      return new Response(
        JSON.stringify({
          notifications: [pendingChangeAfterReadAll],
          unreadCount: 0,
          syncedAt: now
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const client = new EnterpriseNotificationClient({
    onEvent: (ev) => events.push(ev),
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    fetchFn: mockFetch,
    heartbeatIntervalMs: 60_000
  })

  try {
    client.configure({
      serverUrl: 'https://enterprise.tboat.local',
      token: 'tok-fe',
      teamId: 'team-1',
      reason: 'startup'
    })
    sockets[0]!.open()
    await new Promise((r) => setTimeout(r, 20))

    // 1. Sync preserves pending contract_change notification even when readAt is already set
    const syncEvt = events.find((e) => e.kind === 'sync_completed')
    assert.ok(syncEvt && syncEvt.kind === 'sync_completed')
    assert.equal(syncEvt.sync.unreadNotifications.length, 1)
    assert.equal(syncEvt.sync.unreadNotifications[0]!.kind, 'contract_change')
    assert.equal(syncEvt.sync.unreadNotifications[0]!.actionStatus, 'pending')

    // 2. Real-time WS validates contract_change notification_created + contract_change_pushed/applied actions
    sockets[0]!.receiveJson({
      type: 'notification_created',
      unreadCount: 1,
      notification: {
        ...pendingChangeAfterReadAll,
        readAt: null
      }
    })
    sockets[0]!.receiveJson({
      type: 'requirement_updated',
      teamId: 'team-1',
      requirementId: 'req-99',
      requirementCode: 'REQ-99',
      boardStatus: 'done',
      action: 'contract_change_pushed',
      updatedAt: now
    })
    sockets[0]!.receiveJson({
      type: 'requirement_updated',
      teamId: 'team-1',
      requirementId: 'req-99',
      requirementCode: 'REQ-99',
      boardStatus: 'in_progress',
      action: 'contract_change_applied',
      updatedAt: now
    })

    const wsEvents = events.filter((e) => e.kind === 'ws_event')
    assert.equal(wsEvents.length, 3)
    const createdNotifEvt = wsEvents[0]!
    assert.ok(createdNotifEvt.kind === 'ws_event' && createdNotifEvt.event.type === 'notification_created')
    assert.equal(createdNotifEvt.event.notification.kind, 'contract_change')
    assert.equal(createdNotifEvt.event.notification.actionStatus, 'pending')

    // 3. Even when Frontend stage & whole requirement are 'done', pending contract_change surfaces alert
    const pendingPerspective = deriveMyRequirementPerspective(
      completedRequirement,
      'user-fe',
      syncEvt.sync.unreadNotifications
    )
    assert.equal(pendingPerspective.isAssignedToMe, true)
    assert.equal(pendingPerspective.myStatus, 'done')
    assert.equal(pendingPerspective.hasPendingChange, true)
    assert.equal(pendingPerspective.primaryStage?.id, 'stage-fe')
    assert.equal(pendingPerspective.pendingChangeNotifications.length, 1)

    // 4. Applying contract change marks notification 'applied' and reopens Frontend stage -> 'in_progress'
    const reopenedRequirement: Requirement = {
      ...completedRequirement,
      boardStatus: 'in_progress',
      stages: completedRequirement.stages.map((s) =>
        s.id === 'stage-fe' ? { ...s, status: 'active' } : s
      )
    }
    const appliedNotification: RequirementNotification = {
      ...pendingChangeAfterReadAll,
      actionStatus: 'applied',
      actedAt: now
    }
    const appliedPerspective = deriveMyRequirementPerspective(reopenedRequirement, 'user-fe', [
      appliedNotification
    ])
    assert.equal(appliedPerspective.hasPendingChange, false)
    assert.equal(appliedPerspective.myStatus, 'in_progress')

    // 5. Ignoring contract change marks notification 'ignored' while keeping Frontend stage 'done'
    const ignoredNotification: RequirementNotification = {
      ...pendingChangeAfterReadAll,
      actionStatus: 'ignored',
      actedAt: now
    }
    const ignoredPerspective = deriveMyRequirementPerspective(completedRequirement, 'user-fe', [
      ignoredNotification
    ])
    assert.equal(ignoredPerspective.hasPendingChange, false)
    assert.equal(ignoredPerspective.myStatus, 'done')

    // 6. Direct caller-initiated syncRequirements / fetchNotifications with emitEvent: false does not broadcast duplicate IPC events
    const eventCountBeforeDirectSync = events.length
    const directSync = await client.syncRequirements({ reason: 'manual', emitEvent: false })
    assert.equal(directSync.ok, true)
    assert.equal(directSync.data?.requirements.length, 1)
    const directNotifs = await client.fetchNotifications({ limit: 50, emitEvent: false })
    assert.equal(directNotifs.ok, true)
    assert.equal(directNotifs.data?.notifications.length, 1)
    const emittedSyncOrNotifAfter = events
      .slice(eventCountBeforeDirectSync)
      .filter((e) => e.kind === 'sync_completed' || e.kind === 'notifications_updated')
    assert.equal(emittedSyncOrNotifAfter.length, 0)
  } finally {
    client.dispose()
  }
})

test('EnterpriseNotificationClient forwards requirement_group_message, group_mention, requirement_group_members_updated, and notifications_read', async () => {
  const events: EnterpriseNotificationEvent[] = []
  const sockets: FakeWebSocket[] = []
  const now = new Date().toISOString()

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/requirements/sync')) {
      return new Response(
        JSON.stringify({
          syncedAt: now,
          activeSprint: null,
          sprints: [],
          requirements: [],
          myRequirements: [],
          unreadNotifications: [],
          unreadCount: 0
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(
      JSON.stringify({ notifications: [], unreadCount: 0, syncedAt: now }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const client = new EnterpriseNotificationClient({
    onEvent: (ev) => events.push(ev),
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    fetchFn: mockFetch,
    heartbeatIntervalMs: 60_000
  })

  try {
    client.configure({
      serverUrl: 'https://enterprise.tboat.local',
      token: 'tok-abc',
      teamId: 'team-1',
      reason: 'startup'
    })
    sockets[0]!.open()
    await new Promise((r) => setTimeout(r, 15))

    sockets[0]!.receiveJson({
      type: 'requirement_group_message',
      teamId: 'team-1',
      requirementId: 'req-101',
      requirementCode: 'REQ-101',
      groupSessionId: 'sess-101',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'msg-1',
        sessionId: 'sess-101',
        seq: 5,
        authorType: 'human',
        authorUserId: 'user-1',
        authorDisplayName: 'Alice',
        content: '@Bob please check this API change',
        mentions: ['@Bob'],
        messageKind: 'chat',
        mentionedUserIds: ['user-2'],
        mentionTargets: [{ kind: 'user', userId: 'user-2', displayName: 'Bob', handle: 'Bob' }],
        metadata: {},
        createdAt: now
      }
    })

    sockets[0]!.receiveJson({
      type: 'notification_created',
      unreadCount: 1,
      notification: {
        id: 'notif-mention-1',
        teamId: 'team-1',
        recipientUserId: 'user-2',
        actorUserId: 'user-1',
        actorDisplayName: 'Alice',
        requirementId: 'req-101',
        requirementCode: 'REQ-101',
        requirementTitle: 'Group Chat Alerts',
        kind: 'group_mention',
        title: 'Alice mentioned you in REQ-101',
        body: '@Bob please check this API change',
        payload: {
          groupSessionId: 'sess-101',
          groupMessageId: 'msg-1',
          groupMessageSeq: 5,
          excerpt: '@Bob please check this API change'
        },
        actionStatus: 'none',
        createdAt: now
      }
    })

    sockets[0]!.receiveJson({
      type: 'requirement_group_members_updated',
      teamId: 'team-1',
      requirementId: 'req-101',
      groupSessionId: 'sess-101',
      members: [
        {
          id: 'sm-1',
          sessionId: 'sess-101',
          userId: 'user-1',
          displayName: 'Alice',
          email: 'alice@example.com',
          role: 'owner',
          joinedAt: now,
          locked: true,
          lockReason: 'creator'
        },
        {
          id: 'sm-2',
          sessionId: 'sess-101',
          userId: 'user-3',
          displayName: 'Carol',
          email: 'carol@example.com',
          role: 'member',
          joinedAt: now,
          locked: false,
          lockReason: null
        }
      ],
      addedUserIds: ['user-3'],
      removedUserIds: [],
      actorUserId: 'user-1'
    })

    sockets[0]!.receiveJson({
      type: 'notifications_read',
      teamId: 'team-1',
      notificationIds: ['notif-mention-1'],
      all: false,
      unreadCount: 0
    })

    const wsEvents = events.filter((e) => e.kind === 'ws_event')
    assert.equal(wsEvents.length, 4)

    const gmEvt = wsEvents[0]!
    assert.ok(gmEvt.kind === 'ws_event' && gmEvt.event.type === 'requirement_group_message')
    assert.equal(gmEvt.event.mentionedMe, true)
    assert.equal(gmEvt.event.message.id, 'msg-1')

    const mentionNotifEvt = wsEvents[1]!
    assert.ok(mentionNotifEvt.kind === 'ws_event' && mentionNotifEvt.event.type === 'notification_created')
    assert.equal(mentionNotifEvt.event.notification.kind, 'group_mention')
    assert.equal(mentionNotifEvt.event.unreadCount, 1)

    const membersEvt = wsEvents[2]!
    assert.ok(membersEvt.kind === 'ws_event' && membersEvt.event.type === 'requirement_group_members_updated')
    assert.deepEqual(membersEvt.event.addedUserIds, ['user-3'])
    assert.equal(membersEvt.event.members[0]?.locked, true)
    assert.equal(membersEvt.event.members[0]?.lockReason, 'creator')

    const readEvt = wsEvents[3]!
    assert.ok(readEvt.kind === 'ws_event' && readEvt.event.type === 'notifications_read')
    assert.deepEqual(readEvt.event.notificationIds, ['notif-mention-1'])
    assert.equal(readEvt.event.unreadCount, 0)
  } finally {
    client.dispose()
  }
})

test('EnterpriseNotificationClient pong watchdog closes half-open sockets and schedules reconnect', async () => {
  const events: EnterpriseNotificationEvent[] = []
  const sockets: FakeWebSocket[] = []
  const now = new Date().toISOString()

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/requirements/sync')) {
      return new Response(
        JSON.stringify({
          syncedAt: now,
          activeSprint: null,
          sprints: [],
          requirements: [],
          myRequirements: [],
          unreadNotifications: [],
          unreadCount: 0
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(
      JSON.stringify({ notifications: [], unreadCount: 0, syncedAt: now }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const client = new EnterpriseNotificationClient({
    onEvent: (ev) => events.push(ev),
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    fetchFn: mockFetch,
    heartbeatIntervalMs: 30,
    pongTimeoutMs: 40,
    baseReconnectMs: 25,
    maxReconnectMs: 50
  })

  try {
    client.configure({
      serverUrl: 'https://enterprise.tboat.local',
      token: 'tok-abc',
      teamId: 'team-1',
      reason: 'startup'
    })
    assert.equal(sockets.length, 1)
    sockets[0]!.open()

    // Wait for ping + pong timeout without replying pong
    await new Promise((r) => setTimeout(r, 110))
    assert.equal(client.getStatus().connected, false)
    assert.ok(sockets[0]!.sent.some((s) => JSON.parse(s).type === 'ping'))
    assert.ok(
      sockets[0]!.closeCalls.some((c) => c.code === 4000 && c.reason === 'pong_timeout'),
      'expected socket to be closed with 4000 pong_timeout'
    )

    // Reconnect timer should open a second socket (baseReconnectMs 25ms + up to 450ms jitter)
    await new Promise((r) => setTimeout(r, 550))
    assert.ok(sockets.length >= 2, `expected reconnect socket, got ${sockets.length}`)

    // On second socket, replying with pong keeps it alive past pongTimeoutMs
    const second = sockets[sockets.length - 1]!
    second.open()
    await new Promise((r) => setTimeout(r, 35))
    second.receiveJson({ type: 'pong', timestamp: now })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(client.getStatus().connected, true)
  } finally {
    client.dispose()
  }
})

test('EnterpriseNotificationClient manual reconnect runs a single ws_reconnect sync and auth close stops retry loop', async () => {
  const events: EnterpriseNotificationEvent[] = []
  const sockets: FakeWebSocket[] = []
  const syncUrls: string[] = []
  const now = new Date().toISOString()

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/requirements/sync')) {
      syncUrls.push(url)
      return new Response(
        JSON.stringify({
          syncedAt: now,
          activeSprint: null,
          sprints: [],
          requirements: [],
          myRequirements: [],
          unreadNotifications: [],
          unreadCount: 0
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return new Response(
      JSON.stringify({ notifications: [], unreadCount: 0, syncedAt: now }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  const client = new EnterpriseNotificationClient({
    onEvent: (ev) => events.push(ev),
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url)
      sockets.push(ws)
      return ws
    },
    fetchFn: mockFetch,
    heartbeatIntervalMs: 60_000,
    baseReconnectMs: 25,
    maxReconnectMs: 50
  })

  try {
    client.configure({
      serverUrl: 'https://enterprise.tboat.local',
      token: 'tok-abc',
      teamId: 'team-1',
      reason: 'startup'
    })
    sockets[0]!.open()
    await new Promise((r) => setTimeout(r, 20))

    const syncCountBeforeReconnect = syncUrls.length
    const reconnectSyncEventsBefore = events.filter(
      (e) => e.kind === 'sync_completed' && e.reason === 'ws_reconnect'
    ).length

    client.reconnect()
    assert.equal(sockets.length, 2)
    sockets[1]!.open()
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(
      syncUrls.length - syncCountBeforeReconnect,
      1,
      'manual reconnect() must only trigger ONE /requirements/sync call even after socket opens'
    )
    const reconnectSyncEventsAfter = events.filter(
      (e) => e.kind === 'sync_completed' && e.reason === 'ws_reconnect'
    ).length
    assert.equal(reconnectSyncEventsAfter - reconnectSyncEventsBefore, 1)

    // Auth close code (4401 / Invalid or expired token) stops reconnect loop and emits error status
    sockets[1]!.close(4401, 'Invalid or expired token')
    assert.equal(client.getStatus().connected, false)
    assert.match(client.getStatus().lastError ?? '', /Invalid or expired token/i)

    await new Promise((r) => setTimeout(r, 550))
    assert.equal(
      sockets.length,
      2,
      'auth close (4401) must NOT schedule another reconnect socket'
    )

    // Manual reconnect after re-auth/retry works, and 4403 Forbidden teamId also stops retry loop
    client.reconnect()
    assert.equal(sockets.length, 3)
    sockets[2]!.open()
    sockets[2]!.close(4403, 'Forbidden teamId')
    assert.equal(client.getStatus().connected, false)
    assert.match(client.getStatus().lastError ?? '', /Forbidden teamId/i)

    await new Promise((r) => setTimeout(r, 550))
    assert.equal(
      sockets.length,
      3,
      'auth close (4403) must NOT schedule another reconnect socket'
    )
  } finally {
    client.dispose()
  }
})

test('SettingsStore defaults and persists notifyOnGroupMention and strongMentionAlertWhenFocused', async () => {
  assert.equal(DEFAULT_APP_SETTINGS.notifyOnGroupMention, true)
  assert.equal(DEFAULT_APP_SETTINGS.strongMentionAlertWhenFocused, true)

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-settings-test-'))
  try {
    const store1 = new SettingsStore(tmpDir)
    const initial = await store1.get()
    assert.equal(initial.notifyOnGroupMention, true)
    assert.equal(initial.strongMentionAlertWhenFocused, true)

    const updated = await store1.update({
      notifyOnGroupMention: false,
      strongMentionAlertWhenFocused: false
    })
    assert.equal(updated.notifyOnGroupMention, false)
    assert.equal(updated.strongMentionAlertWhenFocused, false)

    const store2 = new SettingsStore(tmpDir)
    const reloaded = await store2.get()
    assert.equal(reloaded.notifyOnGroupMention, false)
    assert.equal(reloaded.strongMentionAlertWhenFocused, false)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('EnterpriseSseClient emits sse_reconnected on reconnect after EOF and forwards x-team-id', async () => {
  const received: TboatSessionEventPayload[] = []
  const seenTeamHeaders: Array<string | null> = []
  let callCount = 0

  const makeSseStream = (chunks: string[], keepOpen = false): ReadableStream<Uint8Array> => {
    const encoder = new TextEncoder()
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk))
        }
        if (!keepOpen) controller.close()
      }
    })
  }

  const mockFetch: typeof fetch = async (_input, init) => {
    callCount += 1
    const headers = new Headers(init?.headers)
    seenTeamHeaders.push(headers.get('x-team-id'))

    if (callCount === 1) {
      return new Response(
        makeSseStream(['data: {"kind":"heartbeat","timestamp":"2026-01-01T00:00:00Z"}\n\n']),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    if (callCount === 2) {
      throw new Error('temporary network drop')
    }
    return new Response(
      makeSseStream(['data: {"kind":"message_created","message":{"id":"m-2"}}\n\n'], true),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    )
  }

  const sse = new EnterpriseSseClient((payload) => received.push(payload), {
    fetchFn: mockFetch,
    baseRetryMs: 20
  })

  try {
    const sub = sse.subscribe('sess-9', 'https://enterprise.tboat.local', 'tok-1', 'team-9')
    assert.equal(sub.ok, true)

    await new Promise((r) => setTimeout(r, 140))

    assert.ok(callCount >= 3, `expected at least 3 fetch attempts, got ${callCount}`)
    assert.deepEqual(seenTeamHeaders.slice(0, 3), ['team-9', 'team-9', 'team-9'])

    const kinds = received.map((p) => (p.event as { kind?: string }).kind)
    assert.equal(kinds[0], 'heartbeat', 'initial connect must NOT emit sse_reconnected')
    const reconnectIdx = kinds.indexOf('sse_reconnected')
    const msgIdx = kinds.indexOf('message_created')
    assert.ok(reconnectIdx > 0, `expected sse_reconnected after recovery, got ${JSON.stringify(kinds)}`)
    assert.ok(
      msgIdx > reconnectIdx,
      `expected sse_reconnected before resumed stream events, got ${JSON.stringify(kinds)}`
    )
  } finally {
    sse.closeAll()
  }
})
