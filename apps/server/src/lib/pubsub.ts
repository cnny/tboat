import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';
import type { SessionSseEvent, WsNotificationEvent } from '@tboat/protocol';

type SessionEventListener = (event: SessionSseEvent) => void;
type WsNotificationListener = (event: WsNotificationEvent) => void;

const SESSION_CHANNEL_PREFIX = 'tboat:session:';
const USER_NOTIF_CHANNEL_PREFIX = 'tboat:user-notif:';
const TEAM_REQ_CHANNEL_PREFIX = 'tboat:team-req:';
const PRESENCE_KEY_PREFIX = 'tboat:presence:';
const PRESENCE_TTL_SECONDS = 60;
const PRESENCE_HEARTBEAT_MS = 20_000;
const REDIS_RECONNECT_DELAY_MS = 5_000;

export class SessionEventBus {
  private readonly instanceId = crypto.randomBytes(6).toString('hex');
  private readonly emitter = new EventEmitter();
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private redisReady = false;
  private pubReady = false;
  private subReady = false;
  private hasConnectedOnce = false;
  private closing = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private presenceHeartbeatTimer: NodeJS.Timeout | null = null;
  private readonly subscribedChannels = new Map<string, number>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
  private readonly sessionPresence = new Map<string, Map<string, number>>();

  constructor(private readonly redisUrl: string | null) {
    this.emitter.setMaxListeners(1000);
  }

  private syncRedisReady(): void {
    this.redisReady = !this.closing && this.pubReady && this.subReady;
  }

  private async resubscribeAllChannels(): Promise<boolean> {
    if (this.closing || !this.subClient) return false;
    const channels = Array.from(this.subscribedChannels.keys());
    if (channels.length === 0) return true;
    try {
      await this.subClient.subscribe(...channels);
      return true;
    } catch {
      this.subReady = false;
      this.redisReady = false;
      return false;
    }
  }

  private scheduleReconnect(): void {
    if (this.closing || !this.redisUrl || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing || this.pubClient || this.subClient) return;
      void this.init();
    }, REDIS_RECONNECT_DELAY_MS);
    this.reconnectTimer.unref();
  }

  private ensurePresenceHeartbeat(): void {
    if (this.presenceHeartbeatTimer || this.closing) return;
    this.presenceHeartbeatTimer = setInterval(() => {
      if (this.closing || this.sessionPresence.size === 0) {
        this.stopPresenceHeartbeat();
        return;
      }
      if (!this.pubReady || !this.pubClient) return;
      for (const [sessionId, counts] of this.sessionPresence) {
        if (counts.size === 0) continue;
        const key = this.instancePresenceKey(sessionId);
        const flatEntries: string[] = [];
        for (const [uid, cnt] of counts) {
          if (cnt > 0) flatEntries.push(uid, String(cnt));
        }
        if (flatEntries.length === 0) continue;
        void this.pubClient
          .hset(key, ...flatEntries)
          .then(() => this.pubClient?.expire(key, PRESENCE_TTL_SECONDS))
          .catch(() => {
            this.pubReady = false;
            this.syncRedisReady();
          });
      }
    }, PRESENCE_HEARTBEAT_MS);
    this.presenceHeartbeatTimer.unref();
  }

  private stopPresenceHeartbeat(): void {
    if (this.presenceHeartbeatTimer) {
      clearInterval(this.presenceHeartbeatTimer);
      this.presenceHeartbeatTimer = null;
    }
  }

  async init(): Promise<void> {
    if (!this.redisUrl || this.closing) {
      return;
    }
    const retryStrategy = (times: number): number | null => {
      if (this.closing || !this.hasConnectedOnce) {
        return null;
      }
      return Math.min(30_000, 250 * 2 ** Math.min(times - 1, 7));
    };

    let pub: Redis | null = null;
    let sub: Redis | null = null;

    try {
      pub = new Redis(this.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 2500,
        retryStrategy,
      });
      sub = new Redis(this.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 2500,
        retryStrategy,
      });

      const localPub = pub;
      const localSub = sub;

      localPub.on('error', () => {
        this.pubReady = false;
        this.syncRedisReady();
      });
      localPub.on('close', () => {
        this.pubReady = false;
        this.syncRedisReady();
      });
      localPub.on('ready', () => {
        this.pubReady = true;
        this.syncRedisReady();
      });

      localSub.on('error', () => {
        this.subReady = false;
        this.syncRedisReady();
      });
      localSub.on('close', () => {
        this.subReady = false;
        this.syncRedisReady();
      });
      localSub.on('ready', () => {
        if (this.hasConnectedOnce) {
          void this.resubscribeAllChannels().then((ok) => {
            if (
              ok &&
              !this.closing &&
              this.subClient === localSub &&
              localSub.status === 'ready'
            ) {
              this.subReady = true;
              this.syncRedisReady();
            }
          });
        } else {
          this.subReady = true;
          this.syncRedisReady();
        }
      });

      await Promise.all([localPub.connect(), localSub.connect()]);
      await localPub.ping();

      localSub.on('message', (channel: string, raw: string) => {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (channel.startsWith(SESSION_CHANNEL_PREFIX)) {
            this.emitter.emit(channel, parsed as SessionSseEvent);
          } else if (
            channel.startsWith(USER_NOTIF_CHANNEL_PREFIX) ||
            channel.startsWith(TEAM_REQ_CHANNEL_PREFIX)
          ) {
            this.emitter.emit(channel, parsed as WsNotificationEvent);
          }
        } catch {
          // Ignore malformed payloads
        }
      });

      this.pubClient = localPub;
      this.subClient = localSub;
      this.hasConnectedOnce = true;
      this.pubReady = true;
      this.subReady = true;
      this.syncRedisReady();
      await this.resubscribeAllChannels();
    } catch {
      // Disconnect local sockets immediately to avoid connection leaks on partial failure
      try {
        pub?.disconnect();
      } catch {
        // ignore
      }
      try {
        sub?.disconnect();
      } catch {
        // ignore
      }
      this.redisReady = false;
      this.pubReady = false;
      this.subReady = false;
      this.pubClient = null;
      this.subClient = null;
      this.scheduleReconnect();
    }
  }

  get mode(): 'redis' | 'memory_fallback' {
    return this.redisReady ? 'redis' : 'memory_fallback';
  }

  private async publishChannel(channel: string, payload: unknown): Promise<void> {
    if (this.pubReady && this.pubClient) {
      try {
        await this.pubClient.publish(channel, JSON.stringify(payload));
        return;
      } catch {
        this.pubReady = false;
        this.syncRedisReady();
      }
    }
    this.emitter.emit(channel, payload);
  }

  private async subscribeChannel<T>(
    channel: string,
    listener: (event: T) => void,
  ): Promise<() => Promise<void>> {
    this.emitter.on(channel, listener);
    const prev = this.subscribedChannels.get(channel) ?? 0;
    this.subscribedChannels.set(channel, prev + 1);

    // Gate Redis SUBSCRIBE strictly on subReady (independent of pubReady)
    if (this.subReady && this.subClient) {
      let pending = this.pendingSubscribes.get(channel);
      if (!pending && prev === 0) {
        const subClient = this.subClient;
        pending = (async () => {
          try {
            await subClient.subscribe(channel);
          } catch {
            this.subReady = false;
            this.syncRedisReady();
          } finally {
            this.pendingSubscribes.delete(channel);
          }
        })();
        this.pendingSubscribes.set(channel, pending);
      }
      if (pending) {
        await pending;
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.emitter.off(channel, listener);
      const count = (this.subscribedChannels.get(channel) ?? 1) - 1;
      if (count <= 0) {
        this.subscribedChannels.delete(channel);
        const pending = this.pendingSubscribes.get(channel);
        if (pending) {
          await pending;
        }
        if (
          !this.subscribedChannels.has(channel) &&
          this.subReady &&
          this.subClient
        ) {
          try {
            await this.subClient.unsubscribe(channel);
          } catch {
            // ignore
          }
        }
      } else {
        this.subscribedChannels.set(channel, count);
      }
    };
  }

  async publish(sessionId: string, event: SessionSseEvent): Promise<void> {
    await this.publishChannel(`${SESSION_CHANNEL_PREFIX}${sessionId}`, event);
  }

  async subscribe(
    sessionId: string,
    listener: SessionEventListener,
  ): Promise<() => Promise<void>> {
    return this.subscribeChannel(
      `${SESSION_CHANNEL_PREFIX}${sessionId}`,
      listener,
    );
  }

  async publishUserNotification(
    userId: string,
    event: WsNotificationEvent,
  ): Promise<void> {
    await this.publishChannel(`${USER_NOTIF_CHANNEL_PREFIX}${userId}`, event);
  }

  // PostgreSQL already delivers committed changes to every server. Redis would
  // rebroadcast them once per instance.
  deliverKnowledgeChange(
    userId: string,
    event: Extract<WsNotificationEvent, { type: 'knowledge_changed' }>,
  ): void {
    this.emitter.emit(`${USER_NOTIF_CHANNEL_PREFIX}${userId}`, event);
  }

  async subscribeUserNotifications(
    userId: string,
    listener: WsNotificationListener,
  ): Promise<() => Promise<void>> {
    return this.subscribeChannel(
      `${USER_NOTIF_CHANNEL_PREFIX}${userId}`,
      listener,
    );
  }

  async publishTeamRequirementEvent(
    teamId: string,
    event: WsNotificationEvent,
  ): Promise<void> {
    await this.publishChannel(`${TEAM_REQ_CHANNEL_PREFIX}${teamId}`, event);
  }

  async subscribeTeamRequirementEvents(
    teamId: string,
    listener: WsNotificationListener,
  ): Promise<() => Promise<void>> {
    return this.subscribeChannel(
      `${TEAM_REQ_CHANNEL_PREFIX}${teamId}`,
      listener,
    );
  }

  private instancePresenceKey(sessionId: string): string {
    return `${PRESENCE_KEY_PREFIX}${sessionId}:${this.instanceId}`;
  }

  private async scanSessionPresenceKeys(sessionId: string): Promise<string[]> {
    if (!this.pubReady || !this.pubClient) return [];
    const pattern = `${PRESENCE_KEY_PREFIX}${sessionId}:*`;
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await this.pubClient.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      );
      cursor = nextCursor;
      for (const k of batch) keys.push(k);
    } while (cursor !== '0');
    return keys;
  }

  private async readRedisOnlineUserIds(
    sessionId: string,
    fallbackLocal: Map<string, number> | undefined,
  ): Promise<string[]> {
    if (this.pubReady && this.pubClient) {
      try {
        const keys = await this.scanSessionPresenceKeys(sessionId);
        const uniqueUsers = new Set<string>();
        for (const key of keys) {
          const entries = await this.pubClient.hgetall(key);
          for (const [userId, rawCount] of Object.entries(entries)) {
            const parsedCount = Number.parseInt(rawCount, 10);
            if (!Number.isFinite(parsedCount) || parsedCount <= 0) continue;
            if (userId) uniqueUsers.add(userId);
          }
        }
        return Array.from(uniqueUsers);
      } catch {
        this.pubReady = false;
        this.syncRedisReady();
      }
    }
    return fallbackLocal ? Array.from(fallbackLocal.keys()) : [];
  }

  async trackPresenceJoin(sessionId: string, userId: string): Promise<string[]> {
    let counts = this.sessionPresence.get(sessionId);
    if (!counts) {
      counts = new Map();
      this.sessionPresence.set(sessionId, counts);
    }
    const nextCount = (counts.get(userId) ?? 0) + 1;
    counts.set(userId, nextCount);
    this.ensurePresenceHeartbeat();

    if (this.pubReady && this.pubClient) {
      try {
        const key = this.instancePresenceKey(sessionId);
        await this.pubClient.hset(key, userId, String(nextCount));
        await this.pubClient.expire(key, PRESENCE_TTL_SECONDS);
      } catch {
        this.pubReady = false;
        this.syncRedisReady();
      }
    }

    const onlineUserIds = await this.readRedisOnlineUserIds(sessionId, counts);
    await this.publish(sessionId, {
      kind: 'presence',
      sessionId,
      onlineUserIds,
    });
    return onlineUserIds;
  }

  async trackPresenceLeave(sessionId: string, userId: string): Promise<string[]> {
    const counts = this.sessionPresence.get(sessionId);
    const next = (counts?.get(userId) ?? 1) - 1;
    if (counts) {
      if (next <= 0) {
        counts.delete(userId);
      } else {
        counts.set(userId, next);
      }
      if (counts.size === 0) {
        this.sessionPresence.delete(sessionId);
      }
    }
    if (this.sessionPresence.size === 0) {
      this.stopPresenceHeartbeat();
    }

    if (this.pubReady && this.pubClient) {
      try {
        const key = this.instancePresenceKey(sessionId);
        if (next <= 0) {
          await this.pubClient.hdel(key, userId);
          if (!this.sessionPresence.has(sessionId)) {
            await this.pubClient.del(key);
          }
        } else {
          await this.pubClient.hset(key, userId, String(next));
          await this.pubClient.expire(key, PRESENCE_TTL_SECONDS);
        }
      } catch {
        this.pubReady = false;
        this.syncRedisReady();
      }
    }

    const onlineUserIds = await this.readRedisOnlineUserIds(
      sessionId,
      this.sessionPresence.get(sessionId),
    );
    await this.publish(sessionId, {
      kind: 'presence',
      sessionId,
      onlineUserIds,
    });
    return onlineUserIds;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPresenceHeartbeat();

    // Best-effort cleanup of this instance's per-instance Redis presence keys
    if (this.pubReady && this.pubClient && this.sessionPresence.size > 0) {
      const keys = Array.from(this.sessionPresence.keys()).map((s) =>
        this.instancePresenceKey(s),
      );
      if (keys.length > 0) {
        try {
          await this.pubClient.del(...keys);
        } catch {
          // Ignore shutdown cleanup errors
        }
      }
    }
    this.sessionPresence.clear();
    this.redisReady = false;
    this.pubReady = false;
    this.subReady = false;
    this.pendingSubscribes.clear();
    this.emitter.removeAllListeners();
    if (this.subClient) {
      try {
        await this.subClient.quit();
      } catch {
        this.subClient.disconnect();
      }
      this.subClient = null;
    }
    if (this.pubClient) {
      try {
        await this.pubClient.quit();
      } catch {
        this.pubClient.disconnect();
      }
      this.pubClient = null;
    }
  }
}
