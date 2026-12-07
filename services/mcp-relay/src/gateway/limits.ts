// PAN-6243 WI-6 (G-9, G-10, G-23): the gateway's fixed-window rate limits and
// its per-hostname count of in-flight machine fetches. A window starts at a
// key's first hit; a refused hit does not count. Each bucket holds at most
// `maxKeys` keys: a new key on a full bucket first drops expired windows and
// is refused when none expired (fail closed).

import type { Scheduler } from '../tunnels.ts';
import type { GatewayBucket, GatewayLimits } from './context.ts';

export interface BucketRule {
  readonly limit: number;
  readonly windowMs: number;
}

const MINUTE_MS = 60_000;

export const GATEWAY_LIMITS: Readonly<Record<GatewayBucket, BucketRule>> = {
  register: { limit: 20, windowMs: 10 * MINUTE_MS },
  sign_in: { limit: 30, windowMs: 10 * MINUTE_MS },
  status: { limit: 60, windowMs: MINUTE_MS },
  token: { limit: 120, windowMs: 10 * MINUTE_MS },
  review_login: { limit: 10, windowMs: 15 * MINUTE_MS },
  mcp: { limit: 120, windowMs: MINUTE_MS },
};

export const DEFAULT_MAX_KEYS = 10_000;

interface Window {
  start: number;
  count: number;
}

export function createGatewayLimits(opts: {
  scheduler: Scheduler;
  overrides?: Partial<Record<GatewayBucket, BucketRule>>;
  maxKeys?: number;
}): GatewayLimits {
  const rules: Record<GatewayBucket, BucketRule> = { ...GATEWAY_LIMITS, ...opts.overrides };
  const maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS;
  const buckets = new Map<GatewayBucket, Map<string, Window>>();

  function secondsUntil(end: number, now: number): number {
    return Math.max(1, Math.ceil((end - now) / 1000));
  }

  return {
    hit(bucket, key) {
      const rule = rules[bucket];
      const now = opts.scheduler.now();
      let windows = buckets.get(bucket);
      if (windows === undefined) {
        windows = new Map();
        buckets.set(bucket, windows);
      }
      let window = windows.get(key);
      if (window !== undefined && now - window.start >= rule.windowMs) {
        windows.delete(key);
        window = undefined;
      }
      if (window === undefined) {
        if (windows.size >= maxKeys) {
          for (const [k, w] of windows) if (now - w.start >= rule.windowMs) windows.delete(k);
          if (windows.size >= maxKeys) return { allowed: false, retryAfterSeconds: secondsUntil(now + rule.windowMs, now) };
        }
        windows.set(key, { start: now, count: 1 });
        return { allowed: true };
      }
      if (window.count >= rule.limit) {
        return { allowed: false, retryAfterSeconds: secondsUntil(window.start + rule.windowMs, now) };
      }
      window.count += 1;
      return { allowed: true };
    },
  };
}

export interface Concurrency {
  /** False when `key` already holds `max` slots. */
  acquire(key: string): boolean;
  release(key: string): void;
}

export function createConcurrency(max: number): Concurrency {
  const counts = new Map<string, number>();
  return {
    acquire(key) {
      const count = counts.get(key) ?? 0;
      if (count >= max) return false;
      counts.set(key, count + 1);
      return true;
    },
    release(key) {
      const count = counts.get(key) ?? 0;
      if (count <= 1) counts.delete(key);
      else counts.set(key, count - 1);
    },
  };
}
