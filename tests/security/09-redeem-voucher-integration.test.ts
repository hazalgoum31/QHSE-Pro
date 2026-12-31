import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  createBillingApp,
  createInMemoryRateLimitStore,
  createRedisRateLimitStore,
  type VerifiedBillingCaller,
} from '../../server/billing';

type DocData = Record<string, unknown>;

function createInMemoryFirestore() {
  const store = new Map<string, DocData>();
  const makeRef = (path: string) => ({ path });
  const db = {
    collection: (name: string) => ({ doc: (id: string) => makeRef(`${name}/${id}`) }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const pendingOps: Array<() => void> = [];
      const tx = {
        async get(ref: { path: string }) {
          const data = store.get(ref.path);
          return { exists: data !== undefined, data: () => (data !== undefined ? { ...data } : undefined) };
        },
        create(ref: { path: string }, data: DocData) {
          if (store.has(ref.path)) throw new Error(`Already exists: ${ref.path}`);
          pendingOps.push(() => store.set(ref.path, { ...data }));
        },
        set(ref: { path: string }, data: DocData) {
          pendingOps.push(() => store.set(ref.path, { ...data }));
        },
        update(ref: { path: string }, data: DocData) {
          pendingOps.push(() => {
            const existing = store.get(ref.path);
            if (!existing) throw new Error(`Missing: ${ref.path}`);
            store.set(ref.path, { ...existing, ...data });
          });
        },
        delete(ref: { path: string }) {
          pendingOps.push(() => store.delete(ref.path));
        },
      };
      const result = await fn(tx);
      for (const op of pendingOps) op();
      return result;
    },
  };
  return {
    db: db as unknown as Firestore,
    store,
    seed: (path: string, data: DocData) => store.set(path, { ...data }),
  };
}

const TOKENS = new Map<string, VerifiedBillingCaller>([
  ['tok-org-admin', { uid: 'uid-org-admin', email: 'admin@alpha.example', emailVerified: true }],
  ['tok-outsider', { uid: 'uid-outsider', email: 'outsider@other.example', emailVerified: true }],
]);

let server: Server;
let baseUrl: string;
const mockDb = createInMemoryFirestore();

beforeAll(async () => {
  const app = createBillingApp({
    db: mockDb.db,
    allowedOrigins: ['https://qhse-pro.example.com'],
    logger: { error: () => {} },
    verifyIdToken: async (token) => {
      const caller = TOKENS.get(token);
      if (!caller) throw new Error('Invalid token');
      return caller;
    },
  });
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((r, rej) => server.close((err) => (err ? rej(err) : r())));
});

beforeEach(() => {
  mockDb.store.clear();
  mockDb.seed('organizations/org-alpha', {
    name: 'Alpha Safety',
    slug: 'ws-alpha-old',
    metricId: 'mtr-alpha',
    adminEmail: 'admin@alpha.example',
    plan: 'trial',
    subscriptionStatus: 'trial',
    subscriptionStartsAt: '2026-12-01',
    subscriptionExpiresAt: '2027-03-31',
    subscriptionExpiresAtTs: Timestamp.fromMillis(Date.parse('2027-03-31T00:00:00.000Z')),
    maxSites: 5,
    annualPriceUsd: 0,
  });
  mockDb.seed('orgDirectory/ws-alpha-old', {
    orgId: 'org-alpha',
    name: 'Alpha Safety',
    slug: 'ws-alpha-old',
    active: true,
  });
  mockDb.seed('users/uid-org-admin', {
    orgId: 'org-alpha',
    email: 'admin@alpha.example',
    role: 'admin',
    status: 'active',
  });
  mockDb.seed('subscriptionVouchers/VCH-ANNUAL-01', {
    plan: 'annual',
    durationDays: 365,
    maxSites: 25,
    annualPriceUsd: 900,
    status: 'available',
  });
});

describe('09 — Voucher Redemption HTTP Integration & Fail-Closed Rate Limiting', () => {
  it('enforces input validation, authorization, server pricing, atomic metrics update, and replay protection', async () => {
    const invalidInput = await fetch(`${baseUrl}/api/billing/vouchers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org-admin' },
      body: JSON.stringify({ orgId: 'bad/id', rawCode: 'x' }),
    });
    expect(invalidInput.status).toBe(400);

    const outsiderRes = await fetch(`${baseUrl}/api/billing/vouchers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-outsider' },
      body: JSON.stringify({ orgId: 'org-alpha', rawCode: 'VCH-ANNUAL-01' }),
    });
    expect(outsiderRes.status).toBe(403);
    expect(await outsiderRes.json()).toMatchObject({ error: 'PERMISSION_DENIED' });

    const missingRes = await fetch(`${baseUrl}/api/billing/vouchers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org-admin' },
      body: JSON.stringify({ orgId: 'org-alpha', rawCode: 'VCH-DOES-NOT-EXIST' }),
    });
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toMatchObject({ error: 'VOUCHER_NOT_FOUND' });

    const okRes = await fetch(`${baseUrl}/api/billing/vouchers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org-admin' },
      body: JSON.stringify({ orgId: 'org-alpha', rawCode: 'vch-annual-01', annualPriceUsd: 0, durationDays: 9999 }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body.plan).toBe('annual');
    expect(body.maxSites).toBe(25);
    expect(body.annualPriceUsd).toBe(900);
    expect(mockDb.store.get('subscriptionVouchers/VCH-ANNUAL-01')?.status).toBe('redeemed');
    expect(mockDb.store.get(`tenantMetrics/${body.metricId}`)?.annualPriceUsd).toBe(900);

    const replayRes = await fetch(`${baseUrl}/api/billing/vouchers/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-org-admin' },
      body: JSON.stringify({ orgId: 'org-alpha', rawCode: 'VCH-ANNUAL-01' }),
    });
    expect(replayRes.status).toBe(409);
    expect(await replayRes.json()).toMatchObject({ error: 'VOUCHER_ALREADY_USED' });
  });

  it('returns 429 RATE_LIMITED when exceeding quota and 503 SERVICE_UNAVAILABLE when Redis fails closed', async () => {
    const baseDeps = {
      db: mockDb.db,
      logger: { error: () => {} },
      verifyIdToken: async () => ({ uid: 'uid-rl-test', email: 'rl@example.com', emailVerified: true }),
    };

    const limitedSrv = createServer(
      createBillingApp({
        ...baseDeps,
        rateLimitStore: createInMemoryRateLimitStore(),
        rateLimitPolicy: { redeem: { windowMs: 60_000, max: 1 } },
      })
    );
    await new Promise<void>((r) => limitedSrv.listen(0, '127.0.0.1', r));
    try {
      const addr = limitedSrv.address();
      if (!addr || typeof addr === 'string') throw new Error('Bind failed');
      const url = `http://127.0.0.1:${addr.port}/api/billing/vouchers/redeem`;
      const init = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ orgId: 'bad/id', rawCode: 'x' }),
      };
      expect((await fetch(url, init)).status).toBe(400);
      const second = await fetch(url, init);
      expect(second.status).toBe(429);
      expect(second.headers.get('retry-after')).toBeTruthy();
      expect(await second.json()).toMatchObject({ error: 'RATE_LIMITED' });
    } finally {
      await new Promise<void>((r) => limitedSrv.close(() => r()));
    }

    const outageSrv = createServer(
      createBillingApp({
        ...baseDeps,
        rateLimitStore: createRedisRateLimitStore({
          eval: async () => {
            throw new Error('REDIS_TIMEOUT');
          },
        }),
      })
    );
    await new Promise<void>((r) => outageSrv.listen(0, '127.0.0.1', r));
    try {
      const addr = outageSrv.address();
      if (!addr || typeof addr === 'string') throw new Error('Bind failed');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/billing/trials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ name: 'Org', acceptedTerms: true }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'SERVICE_UNAVAILABLE' });
    } finally {
      await new Promise<void>((r) => outageSrv.close(() => r()));
    }
  });
});
