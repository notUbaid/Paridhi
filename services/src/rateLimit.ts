/**
 * Bounded sliding-window rate limiters: in-memory for single-node/demo/tests, and
 * Postgres-backed (`rate_limit_buckets`) for multi-replica API production safety.
 */
import type { RequestHandler } from 'express';
import type { Database } from './db.js';
import { HttpError } from './http.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string, maxRequests: number, windowMs: number, nowMs?: number): RateLimitResult | Promise<RateLimitResult>;
}

export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxKeys: number;
  private lastPrunedAt = 0;

  constructor({ maxKeys = 10_000 } = {}) {
    this.maxKeys = maxKeys;
  }

  check(key: string, maxRequests: number, windowMs: number, nowMs = Date.now()): RateLimitResult {
    if (nowMs - this.lastPrunedAt > Math.max(windowMs, 60_000) || this.hits.size > this.maxKeys) {
      this.prune(nowMs, windowMs);
    }
    const cutoff = nowMs - windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= maxRequests) {
      const retryAfterMs = Math.max(1000, recent[0] + windowMs - nowMs);
      this.hits.set(key, recent);
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return { allowed: true, remaining: maxRequests - recent.length, retryAfterSeconds: 0 };
  }

  private prune(nowMs: number, windowMs: number): void {
    const cutoff = nowMs - windowMs;
    for (const [key, timestamps] of this.hits.entries()) {
      const kept = timestamps.filter((t) => t > cutoff);
      if (kept.length === 0) this.hits.delete(key);
      else this.hits.set(key, kept);
    }
    if (this.hits.size > this.maxKeys) {
      const excess = this.hits.size - this.maxKeys;
      let removed = 0;
      for (const key of this.hits.keys()) {
        this.hits.delete(key);
        if (++removed >= excess) break;
      }
    }
    this.lastPrunedAt = nowMs;
  }
}

/** Shared Postgres sliding-window rate limiter safe across horizontal API replicas. */
export class PostgresRateLimiter implements RateLimiter {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async check(key: string, maxRequests: number, windowMs: number, nowMs = Date.now()): Promise<RateLimitResult> {
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - windowMs).toISOString();
    return this.db.transaction(async (tx) => {
      await tx.query(`delete from public.rate_limit_buckets where bucket_key = $1 and hit_at <= $2::timestamptz`, [
        key,
        cutoffIso
      ]);
      const { rows } = await tx.query<{ cnt: number; oldest: Date | string | null }>(
        `select count(*)::int as cnt, min(hit_at) as oldest from public.rate_limit_buckets where bucket_key = $1`,
        [key]
      );
      const count = Number(rows[0]?.cnt ?? 0);
      if (count >= maxRequests) {
        const oldestMs = rows[0]?.oldest ? new Date(rows[0].oldest).getTime() : nowMs;
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil((oldestMs + windowMs - nowMs) / 1000))
        };
      }
      await tx.query(`insert into public.rate_limit_buckets (bucket_key, hit_at) values ($1, $2::timestamptz)`, [
        key,
        nowIso
      ]);
      return { allowed: true, remaining: Math.max(0, maxRequests - count - 1), retryAfterSeconds: 0 };
    });
  }
}

export function rateLimitMiddleware(
  limiter: RateLimiter,
  options: { prefix: string; maxRequests: number; windowMs: number; keyFn?: (req: Parameters<RequestHandler>[0]) => string }
): RequestHandler {
  return (req, res, next) => {
    const rawKey = options.keyFn ? options.keyFn(req) : req.ip || 'unknown';
    Promise.resolve(limiter.check(`${options.prefix}:${rawKey}`, options.maxRequests, options.windowMs))
      .then((result) => {
        res.set('X-RateLimit-Remaining', String(result.remaining));
        if (!result.allowed) {
          res.set('Retry-After', String(result.retryAfterSeconds));
          next(new HttpError(429, 'Too many requests. Please slow down and try again shortly.'));
          return;
        }
        next();
      })
      .catch(next);
  };
}
