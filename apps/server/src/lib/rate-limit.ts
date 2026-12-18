import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './auth.js';
import { getRequestLocale, tLocale } from './i18n.js';

export interface RateLimitRule {
  bucket: string;
  limit: number;
  windowMs: number;
}

interface BucketEntry {
  timestamps: number[];
  windowMs: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private lastPruneAt = Date.now();

  constructor(
    private readonly enabled: boolean,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
  ) {}

  private prune(now: number): void {
    if (now - this.lastPruneAt < 60_000 && this.buckets.size < this.maxEntries) {
      return;
    }
    this.lastPruneAt = now;
    for (const [key, entry] of this.buckets) {
      const cutoff = now - entry.windowMs;
      const kept = entry.timestamps.filter((t) => t > cutoff);
      if (kept.length === 0) {
        this.buckets.delete(key);
      } else {
        entry.timestamps = kept;
      }
    }
  }

  private evictIfFull(): void {
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  check(
    req: FastifyRequest,
    reply: FastifyReply,
    rule: RateLimitRule,
    extraKey?: string,
  ): void {
    if (!this.enabled) return;
    const now = Date.now();
    this.prune(now);

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = extraKey
      ? `${rule.bucket}:${ip}:${extraKey}`
      : `${rule.bucket}:${ip}`;
    const cutoff = now - rule.windowMs;
    const existing = this.buckets.get(key);
    const active = existing
      ? existing.timestamps.filter((ts) => ts > cutoff)
      : [];

    if (active.length >= rule.limit) {
      // Refresh LRU insertion order
      if (existing) {
        this.buckets.delete(key);
        this.buckets.set(key, {
          timestamps: active,
          windowMs: Math.max(existing.windowMs, rule.windowMs),
        });
      }
      const oldest = active[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + rule.windowMs - now) / 1000),
      );
      reply.header('Retry-After', String(retryAfterSeconds));
      const locale = getRequestLocale(req);
      throw new AppError(
        429,
        'rate_limited',
        tLocale(
          locale,
          'Too many requests. Please try again later.',
          '请求过于频繁，请稍后再试',
        ),
        { retryAfterSeconds },
      );
    }

    active.push(now);
    if (existing) {
      this.buckets.delete(key);
    } else {
      this.evictIfFull();
    }
    this.buckets.set(key, {
      timestamps: active,
      windowMs: existing
        ? Math.max(existing.windowMs, rule.windowMs)
        : rule.windowMs,
    });
  }
}

export const AUTH_RATE_LIMITS = {
  login: { bucket: 'auth:login', limit: 30, windowMs: 15 * 60 * 1000 },
  register: { bucket: 'auth:register', limit: 10, windowMs: 15 * 60 * 1000 },
  setup: { bucket: 'auth:setup', limit: 10, windowMs: 15 * 60 * 1000 },
} as const satisfies Record<string, RateLimitRule>;
