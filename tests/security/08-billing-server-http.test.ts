import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  createBillingApp,
  TRIAL_DURATION_DAYS,
  type VerifiedBillingCaller,
} from '../../server/billing';

type DocData = Record<string, unknown>;

function createInMemoryFirestore(): {
  db: Firestore;
  store: Map<string, DocData>;
  setForceError: (err: Error | null) => void;
} {
  const store = new Map<string, DocData>();
  let forceError: Error | null = null;
  const makeRef = (path: string) => ({ path });

  const db = {
    collection(collectionName: string) {
      return { doc: (docId: string) => makeRef(`${collectionName}/${docId}`) };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      if (forceError) throw forceError;
      const pendingOps: Array<() => void> = [];
      const tx = {
        async get(ref: { path: string }) {
          const data = store.get(ref.path);
          return { exists: data !== undefined, data: () => (data !== undefined ? { ...data } : undefined) };
        },
        create(ref: { path: string }, data: DocData) {
          if (store.has(ref.path)) throw new Error(`Document already exists: ${ref.path}`);
          pendingOps.push(() => store.set(ref.path, { ...data }));
        },
        set(ref: { path: string }, data: DocData) {
          pendingOps.push(() => store.set(ref.path, { ...data }));
        },
        update(ref: { path: string }, data: DocData) {
          pendingOps.push(() => {
            const existing = store.get(ref.path);
            if (!existing) throw new Error(`Document missing: ${ref.path}`);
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
    setForceError: (err) => {
      forceError = err;
    },
  };
}

const ALLOWED_ORIGIN = 'https://qhse-pro.example.com';
const DISALLOWED_ORIGIN = 'https://evil-attacker.example';

const TOKENS = new Map<string, VerifiedBillingCaller>([
  ['tok-verified-new', { uid: 'uid-new-user', email: 'new-admin@company.example', emailVerified: true, displayName: 'New Admin' }],
  ['tok-unverified', { uid: 'uid-unverified', email: 'unverified@company.example', emailVerified: false }],
]);

let server: Server;
let baseUrl: string;
const mockDb = createInMemoryFirestore();

beforeAll(async () => {
  process.env.ALLOWED_ORIGINS = ALLOWED_ORIGIN;
  const app = createBillingApp({
    db: mockDb.db,
    logger: { error: () => {} },
    verifyIdToken: async (token) => {
      const caller = TOKENS.get(token);
      if (!caller) throw new Error('Invalid or revoked token');
      return caller;
    },
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  mockDb.store.clear();
  mockDb.setForceError(null);
});

describe('08 — Billing Server HTTP (CORS, Auth, Validation & Safe Errors)', () => {
  it('serves /healthz and /api/billing/health with security headers and no wildcard CORS', async () => {
    for (const path of ['/healthz', '/api/billing/health']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('enforces exact CORS allowlist on preflight and POST while blocking disallowed origins', async () => {
    const ok = await fetch(`${baseUrl}/api/billing/trials`, { method: 'OPTIONS', headers: { Origin: ALLOWED_ORIGIN } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(ok.headers.get('vary')).toBe('Origin');

    const okTrailingSlash = await fetch(`${baseUrl}/api/billing/trial`, {
      method: 'OPTIONS',
      headers: { Origin: `${ALLOWED_ORIGIN}/` },
    });
    expect(okTrailingSlash.status).toBe(204);
    expect(okTrailingSlash.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(okTrailingSlash.headers.get('vary')).toBe('Origin');

    const blockedOptions = await fetch(`${baseUrl}/api/billing/trial`, {
      method: 'OPTIONS',
      headers: {
        Origin: DISALLOWED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    expect(blockedOptions.status).toBe(403);
    expect(blockedOptions.headers.get('access-control-allow-origin')).toBeNull();
    expect(blockedOptions.headers.get('vary')).toBe('Origin');
    expect(await blockedOptions.json()).toEqual({ error: 'CORS_ORIGIN_FORBIDDEN' });

    const blockedPost = await fetch(`${baseUrl}/api/billing/trial`, {
      method: 'POST',
      headers: { Origin: DISALLOWED_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(blockedPost.status).toBe(403);
    expect(blockedPost.headers.get('access-control-allow-origin')).toBeNull();
    expect(blockedPost.headers.get('vary')).toBe('Origin');
    expect(await blockedPost.json()).toEqual({ error: 'CORS_ORIGIN_FORBIDDEN' });
  });

  it('rejects missing, invalid, and unverified tokens plus malformed JSON', async () => {
    const noAuth = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Org', acceptedTerms: true }),
    });
    expect(noAuth.status).toBe(401);

    const badToken = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer revoked-token' },
      body: JSON.stringify({ name: 'Test Org', acceptedTerms: true }),
    });
    expect(badToken.status).toBe(401);

    const unverified = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-unverified' },
      body: JSON.stringify({ name: 'Test Org', acceptedTerms: true }),
    });
    expect(unverified.status).toBe(403);
    expect(await unverified.json()).toMatchObject({ error: 'EMAIL_NOT_VERIFIED' });

    const invalidJson = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-verified-new' },
      body: '{not-valid-json',
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toMatchObject({ error: 'INVALID_JSON' });
  });

  it('POST /api/billing/trials enforces 120-day expiry and ignores tampered client fields', async () => {
    const beforeMs = Date.now();
    const res = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
        Authorization: 'Bearer tok-verified-new',
      },
      body: JSON.stringify({
        name: 'Secure Trial Corp',
        expectedSites: 999,
        acceptedTerms: true,
        plan: 'enterprise',
        subscriptionExpiresAt: '2099-12-31',
        annualPriceUsd: 0,
        maxSites: 500,
      }),
    });

    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.plan).toBe('trial');
    expect(body.subscriptionStatus).toBe('trial');
    expect(body.maxSites).toBe(10);
    expect(body.annualPriceUsd).toBe(0);

    const org = mockDb.store.get(`organizations/${body.orgId}`)!;
    const expiresTs = org.subscriptionExpiresAtTs as Timestamp;
    expect(expiresTs.toMillis()).toBeGreaterThan(beforeMs + (TRIAL_DURATION_DAYS - 1) * 86_400_000);
    expect(expiresTs.toMillis()).toBeLessThan(Date.now() + (TRIAL_DURATION_DAYS + 1) * 86_400_000);
    expect(mockDb.store.get(`tenantMetrics/${body.metricId}`)?.maxSites).toBe(10);
  });

  it('returns 500 INTERNAL_ERROR without leaking internal exception messages or stack traces', async () => {
    mockDb.setForceError(new Error('SECRET_INTERNAL_DATABASE_DETAILS'));
    const res = await fetch(`${baseUrl}/api/billing/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-verified-new' },
      body: JSON.stringify({ name: 'Error Test Org', acceptedTerms: true }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'INTERNAL_ERROR' });
    expect(text).not.toContain('SECRET_INTERNAL_DATABASE_DETAILS');
  });
});
