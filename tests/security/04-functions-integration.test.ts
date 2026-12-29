import { describe, expect, it } from 'vitest';

const PROJECT_ID = 'demo-qhse-pro-security-test';
const AUTH_URL = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/us-central1`;
const API_KEY = 'fake-api-key';

type CallableResponse = {
  ok: boolean;
  status: number;
  body: { result?: Record<string, unknown>; error?: { status?: string; message?: string } };
};

async function createEmulatorUser(email: string, verifyEmail: boolean): Promise<string> {
  const created = await fetch(`${AUTH_URL}/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'Test-only-Password-123!', returnSecureToken: true }),
  });
  const account = await created.json() as { idToken?: string; error?: { message?: string } };
  if (!created.ok || !account.idToken) {
    throw new Error(`Auth Emulator user creation failed: ${account.error?.message || created.status}`);
  }
  if (!verifyEmail) return account.idToken;

  const updated = await fetch(`${AUTH_URL}/accounts:update?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: account.idToken, emailVerified: true, returnSecureToken: true }),
  });
  const verified = await updated.json() as { idToken?: string; error?: { message?: string } };
  if (!updated.ok || !verified.idToken) {
    throw new Error(`Auth Emulator verification failed: ${verified.error?.message || updated.status}`);
  }
  return verified.idToken;
}

let cachedPlatformOwnerToken: string | undefined;

async function platformOwnerToken(): Promise<string> {
  if (!cachedPlatformOwnerToken) {
    cachedPlatformOwnerToken = await createEmulatorUser('hamouda14250@gmail.com', true);
  }
  return cachedPlatformOwnerToken;
}

async function callFunction(
  name: string,
  data: Record<string, unknown>,
  idToken?: string,
): Promise<CallableResponse> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idToken) headers.authorization = `Bearer ${idToken}`;
  const response = await fetch(`${FUNCTIONS_URL}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data }),
  });
  return { ok: response.ok, status: response.status, body: await response.json() as CallableResponse['body'] };
}

describe('Cloud Functions integration — Firebase Emulator only', () => {
  it('rejects unauthenticated and unverified organization creation', async () => {
    const anonymous = await callFunction('createSelfServiceOrganization', { name: 'Denied Anonymous Org' });
    expect(anonymous.ok).toBe(false);
    expect(anonymous.body.error?.status).toBe('UNAUTHENTICATED');

    const unverifiedToken = await createEmulatorUser(
      `unverified-${Date.now()}@example.test`,
      false,
    );
    const unverified = await callFunction(
      'createSelfServiceOrganization',
      { name: 'Denied Unverified Org' },
      unverifiedToken,
    );
    expect(unverified.ok).toBe(false);
    expect(unverified.body.error?.status).toBe('UNAUTHENTICATED');
  }, 30000);

  it('rejects voucher issuance by a verified non-platform user', async () => {
    const token = await createEmulatorUser(`tenant-${Date.now()}@example.test`, true);
    const response = await callFunction('createSubscriptionVouchers', {
      count: 1,
      plan: 'annual',
      maxSites: 5,
      durationDays: 365,
      annualPriceUsd: 600,
    }, token);

    expect(response.ok).toBe(false);
    expect(response.body.error?.status).toBe('PERMISSION_DENIED');
  }, 30000);

  it('creates an organization and permits a voucher to be redeemed only once', async () => {
    const suffix = Date.now();
    const orgToken = await createEmulatorUser(`org-admin-${suffix}@example.test`, true);
    const ownerToken = await platformOwnerToken();

    const createdOrg = await callFunction('createSelfServiceOrganization', {
      name: `Emulator Integration Org ${suffix}`,
      country: 'Algeria',
      expectedSites: 3,
    }, orgToken);
    expect(createdOrg.ok).toBe(true);
    const orgId = String(createdOrg.body.result?.organization && (
      createdOrg.body.result.organization as Record<string, unknown>
    ).id || '');
    expect(orgId).toMatch(/^org-/);

    const issued = await callFunction('createSubscriptionVouchers', {
      count: 1,
      plan: 'annual',
      maxSites: 8,
      durationDays: 365,
      annualPriceUsd: 600,
    }, ownerToken);
    expect(issued.ok).toBe(true);
    const codes = issued.body.result?.codes as string[] | undefined;
    expect(codes).toHaveLength(1);

    const attempts = await Promise.all([
      callFunction('redeemSubscriptionVoucher', { orgId, code: codes?.[0] }, orgToken),
      callFunction('redeemSubscriptionVoucher', { orgId, code: codes?.[0] }, orgToken),
    ]);
    expect(attempts.filter((attempt) => attempt.ok)).toHaveLength(1);
    expect(attempts.filter((attempt) => !attempt.ok)).toHaveLength(1);
  }, 60000);

  it('rejects invalid voucher issuance parameters', async () => {
    const ownerToken = await createEmulatorUser('hamouda14250@gmail.com', true);
    const response = await callFunction('createSubscriptionVouchers', {
      count: 11,
      plan: 'annual',
      maxSites: 5,
      durationDays: 365,
      annualPriceUsd: 600,
    }, ownerToken);

    expect(response.ok).toBe(false);
    expect(response.body.error?.status).toBe('INVALID_ARGUMENT');
  }, 30000);
});
