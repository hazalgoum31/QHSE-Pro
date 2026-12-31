import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRateLimitStore,
  createRedisRateLimitStore,
  type RateLimitDecision,
  type RateLimitStore,
  type RedisLikeClient,
} from '../../server/billing/rateLimitStore.js';
import {
  assertProductionRateLimitStore,
  createBillingServer,
} from '../../server/server.js';

/**
 * مخزن مشترك في الذاكرة يحاكي عدادًا مركزيًا ذريًا (مثل Redis Lua)
 * بين نسختين منفصلتين من الخادم في الاختبار.
 */
function createSharedTestStore(): RateLimitStore {
  const buckets = new Map<string, { count: number; expiresAt: number }>();

  return {
    async consume(
      key: string,
      windowMs: number,
      max: number
    ): Promise<RateLimitDecision> {
      const now = Date.now();
      const existing = buckets.get(key);

      if (!existing || existing.expiresAt <= now) {
        const next = { count: 1, expiresAt: now + windowMs };
        buckets.set(key, next);
        return {
          allowed: max >= 1,
          remaining: Math.max(0, max - 1),
          retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)),
        };
      }

      existing.count += 1;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.expiresAt - now) / 1000)
      );

      return {
        allowed: existing.count <= max,
        remaining: Math.max(0, max - existing.count),
        retryAfterSec,
      };
    },
  };
}

async function startServerOnEphemeralPort(
  app: ReturnType<typeof createBillingServer>
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('11 — Shared Rate Limiter (Redis Lua & Multi-Replica server.ts)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) {
        await close();
      }
    }
    vi.restoreAllMocks();
  });

  it('enforces fixed-window count via atomic Redis eval and handles closed/fallback failure modes', async () => {
    const counts = new Map<string, number>();
    const evalSpy = vi.fn(
      async (_script: string, numKeys: number, key: string | number, windowMs: string | number): Promise<[number, number]> => {
        expect(numKeys).toBe(1);
        const k = String(key);
        const next = (counts.get(k) ?? 0) + 1;
        counts.set(k, next);
        return [next, Number(windowMs) - 500];
      }
    );
    const redis: RedisLikeClient = { eval: evalSpy };
    const store = createRedisRateLimitStore(redis);

    expect(await store.consume('billing:redeem:u1', 60_000, 2)).toEqual({ allowed: true, remaining: 1, retryAfterSec: 60 });
    expect(await store.consume('billing:redeem:u1', 60_000, 2)).toEqual({ allowed: true, remaining: 0, retryAfterSec: 60 });
    expect(await store.consume('billing:redeem:u1', 60_000, 2)).toEqual({ allowed: false, remaining: 0, retryAfterSec: 60 });

    const failingRedis: RedisLikeClient = {
      eval: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    await expect(createRedisRateLimitStore(failingRedis).consume('k', 60_000, 5)).rejects.toThrow(
      'RATE_LIMIT_STORE_UNAVAILABLE'
    );

    let clock = 1_000;
    const withFallback = createRedisRateLimitStore(failingRedis, {
      failMode: 'fallback',
      fallbackStore: createInMemoryRateLimitStore({ now: () => clock }),
    });
    expect((await withFallback.consume('k1', 10_000, 1)).allowed).toBe(true);
    expect((await withFallback.consume('k1', 10_000, 1)).allowed).toBe(false);
    clock += 10_001;
    expect((await withFallback.consume('k1', 10_000, 1)).allowed).toBe(true);
  });

  it('enforces a combined quota across replica A and replica B and returns 429', async () => {
    const sharedStore = createSharedTestStore();
    const maxRequests = 3;
    const windowMs = 60_000;

    // محاكاة تحقق هوية ثابت للتركيز على عداد Rate Limiter المشترك
    const verifyIdToken = vi.fn().mockResolvedValue({
      uid: 'user-shared-quota',
      email_verified: true,
    });

    const appA = createBillingServer({
      allowedOrigins: ['https://qhse-pro.example.com'],
      rateLimitStore: sharedStore,
      rateLimitConfig: { windowMs, max: maxRequests },
      verifyIdToken,
    });

    const appB = createBillingServer({
      allowedOrigins: ['https://qhse-pro.example.com'],
      rateLimitStore: sharedStore,
      rateLimitConfig: { windowMs, max: maxRequests },
      verifyIdToken,
    });

    const replicaA = await startServerOnEphemeralPort(appA);
    const replicaB = await startServerOnEphemeralPort(appB);
    closers.push(replicaA.close, replicaB.close);

    const headers = {
      Authorization: 'Bearer valid-test-token',
      Origin: 'https://qhse-pro.example.com',
      'Content-Type': 'application/json',
    };

    const r1 = await fetch(`${replicaA.url}/api/billing/trial`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ orgName: 'Replica A Org' }),
    });
    expect(r1.status).not.toBe(429);

    const r2 = await fetch(`${replicaB.url}/api/billing/trial`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ orgName: 'Replica B Org' }),
    });
    expect(r2.status).not.toBe(429);

    const r3 = await fetch(`${replicaA.url}/api/billing/trial`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ orgName: 'Replica A Org 2' }),
    });
    expect(r3.status).not.toBe(429);

    const r4 = await fetch(`${replicaB.url}/api/billing/trial`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ orgName: 'Replica B Org Overflow' }),
    });
    expect(r4.status).toBe(429);
    expect(r4.headers.get('retry-after')).toBeTruthy();

    const health = await fetch(`${replicaB.url}/healthz`);
    expect(health.status).toBe(200);
  });

  it('assertProductionRateLimitStore enforces shared store in multi-replica production deployments', () => {
    const sharedStore = createRedisRateLimitStore({
      eval: async () => [1, 60_000],
    });
    const memoryStore = createInMemoryRateLimitStore();

    // Non-production allows memory default and detects shared when provided
    expect(assertProductionRateLimitStore({ env: { NODE_ENV: 'development' } })).toBe('memory');
    expect(
      assertProductionRateLimitStore({ env: { NODE_ENV: 'test' }, rateLimitStore: sharedStore })
    ).toBe('shared');

    // Production without store fails closed by default (autoscaling posture)
    expect(() =>
      assertProductionRateLimitStore({ env: { NODE_ENV: 'production' } })
    ).toThrow('STARTUP_GUARD_FAILED');

    // Production with explicit multi-replica fails even with single-replica override
    expect(() =>
      assertProductionRateLimitStore({
        env: {
          NODE_ENV: 'production',
          CLOUD_RUN_MAX_INSTANCES: '3',
          ALLOW_SINGLE_REPLICA_IN_MEMORY: 'true',
        },
        rateLimitStore: memoryStore,
      })
    ).toThrow('STARTUP_GUARD_FAILED');

    // Production with storeMode='memory' fails on multi-replica
    expect(() =>
      assertProductionRateLimitStore({
        env: { NODE_ENV: 'production', REPLICA_COUNT: '2' },
        rateLimitStore: createSharedTestStore(),
        storeMode: 'memory',
      })
    ).toThrow('STARTUP_GUARD_FAILED');

    // Single pinned replica with explicit opt-in is permitted
    expect(
      assertProductionRateLimitStore({
        env: {
          NODE_ENV: 'production',
          REPLICA_COUNT: '1',
          ALLOW_SINGLE_REPLICA_IN_MEMORY: 'true',
        },
      })
    ).toBe('memory');

    // Shared Redis store passes in multi-replica production
    expect(
      assertProductionRateLimitStore({
        env: { NODE_ENV: 'production', CLOUD_RUN_MAX_INSTANCES: '10' },
        rateLimitStore: sharedStore,
      })
    ).toBe('shared');

    // createBillingServer enforces the guard automatically on boot
    expect(() =>
      createBillingServer({
        env: { NODE_ENV: 'production', KUBERNETES_REPLICAS: '2' },
        verifyIdToken: async () => ({ uid: 'u1', email_verified: true }),
      })
    ).toThrow('STARTUP_GUARD_FAILED');
  });
});
