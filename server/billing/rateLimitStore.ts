export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimitStore {
  readonly isShared?: boolean;
  consume(key: string, windowMs: number, max: number): Promise<RateLimitDecision>;
}

export interface RedisLikeClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<[number, number]>;
}

// نافذة ثابتة ذرية عبر Lua لتجنب سباق INCR و EXPIRE
const FIXED_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return {current, ttl}
`;

export function createRedisRateLimitStore(
  redis: RedisLikeClient,
  options?: {
    fallbackStore?: RateLimitStore;
    failMode?: 'closed' | 'fallback';
  }
): RateLimitStore {
  const failMode = options?.failMode ?? 'closed';

  return {
    isShared: true,
    async consume(key: string, windowMs: number, max: number): Promise<RateLimitDecision> {
      try {
        const [count, ttlMs] = await redis.eval(FIXED_WINDOW_LUA, 1, key, windowMs);
        const retryAfterSec = Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000));
        return {
          allowed: count <= max,
          remaining: Math.max(0, max - count),
          retryAfterSec,
        };
      } catch {
        if (failMode === 'fallback' && options?.fallbackStore) {
          return options.fallbackStore.consume(key, windowMs, max);
        }
        throw new Error('RATE_LIMIT_STORE_UNAVAILABLE');
      }
    },
  };
}

interface MemoryBucket {
  count: number;
  resetAtMs: number;
}

/**
 * Single-instance fixed-window in-memory rate limit store suitable for local runs,
 * tests, or explicit fallback when Redis is unavailable.
 */
export function createInMemoryRateLimitStore(options?: {
  now?: () => number;
  maxEntries?: number;
}): RateLimitStore {
  const now = options?.now ?? (() => Date.now());
  const maxEntries = options?.maxEntries ?? 10_000;
  const buckets = new Map<string, MemoryBucket>();

  function prune(currentMs: number): void {
    for (const [k, bucket] of buckets) {
      if (bucket.resetAtMs <= currentMs) {
        buckets.delete(k);
      }
    }
    while (buckets.size >= maxEntries) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return {
    isShared: false,
    async consume(key: string, windowMs: number, max: number): Promise<RateLimitDecision> {
      const currentMs = now();
      let bucket = buckets.get(key);

      if (!bucket || bucket.resetAtMs <= currentMs) {
        if (buckets.size >= maxEntries) {
          prune(currentMs);
        }
        bucket = { count: 0, resetAtMs: currentMs + windowMs };
        buckets.set(key, bucket);
      }

      bucket.count += 1;
      const ttlMs = Math.max(0, bucket.resetAtMs - currentMs);
      const retryAfterSec = Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000));

      return {
        allowed: bucket.count <= max,
        remaining: Math.max(0, max - bucket.count),
        retryAfterSec,
      };
    },
  };
}
