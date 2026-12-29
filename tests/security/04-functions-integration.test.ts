import { describe, expect, it } from 'vitest';

const PROJECT_ID = 'demo-qhse-pro-security-test';
const AUTH_URL = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/us-central1`;
const API_KEY = 'fake-api-key';
const TEST_PASSWORD = 'Test-only-Password-123!';

type CallableResponse = {
  ok: boolean;
  status: number;
  body: { result?: Record<string, unknown>; error?: { status?: string; message?: string } };
};

async function createEmulatorUser(email: string, verifyEmail: boolean): Promise<string> {
  const created = await fetch(`${AUTH_URL}/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: TEST_PASSWORD, returnSecureToken: true }),
  });
  const account = await created.json() as { idToken?: string; error?: { message?: string } };
  if (!created.ok || !account.idToken) {
    throw new Error(`Auth Emulator user creation failed: ${account.error?.message || created.status}`);
  }
  if (!verifyEmail) return account.idToken;

  const verificationRequest = await fetch(`${AUTH_URL}/accounts:sendOobCode?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestType: 'VERIFY_EMAIL', idToken: account.idToken }),
  });
  const verificationResult = await verificationRequest.json() as { error?: { message?: string } };
  if (!verificationRequest.ok) {
    throw new Error(`Auth Emulator verification email request failed: ${verificationResult.error?.message || verificationRequest.status}`);
  }

  // Complete the real emulator verification flow using its non-interactive OOB code endpoint.
  const pendingCodes = await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const pendingResult = await pendingCodes.json() as {
    oobCodes?: Array<{ email?: string; requestType?: string; oobCode?: string }>;
  };
  const verificationCode = pendingResult.oobCodes?.find(
    (entry) => entry.email?.toLowerCase() === email.toLowerCase()
      && entry.requestType === 'VERIFY_EMAIL',
  )?.oobCode;
  if (!pendingCodes.ok || !verificationCode) {
    throw new Error('Auth Emulator did not expose the expected email verification code.');
  }

  const updated = await fetch(`${AUTH_URL}/accounts:update?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ oobCode: verificationCode }),
  });
  const updateResult = await updated.json() as { emailVerified?: boolean; error?: { message?: string } };
  if (!updated.ok || updateResult.emailVerified !== true) {
    throw new Error(`Auth Emulator email verification failed: ${updateResult.error?.message || updated.status}`);
  }

  // Re-authenticate after completing email verification so the ID token carries the verified claim.
  const signedIn = await fetch(`${AUTH_URL}/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: TEST_PASSWORD, returnSecureToken: true }),
  });
  const refreshed = await signedIn.json() as { idToken?: string; error?: { message?: string } };
  if (!signedIn.ok || !refreshed.idToken) {
    throw new Error(`Auth Emulator re-authentication failed: ${refreshed.error?.message || signedIn.status}`);
  }

  // Verify both the Auth Emulator user record and the freshly issued JWT claim.
  // This prevents a stale/unverified token from being mistaken for a Functions auth failure.
  const lookup = await fetch(`${AUTH_URL}/accounts:lookup?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: refreshed.idToken }),
  });
  const lookupResult = await lookup.json() as {
    users?: Array<{ emailVerified?: boolean }>;
    error?: { message?: string };
  };
  if (!lookup.ok || !lookupResult.users?.[0]) {
    throw new Error(`Auth Emulator account lookup failed: ${lookupResult.error?.message || lookup.status}`);
  }

  const jwtPayload = JSON.parse(
    Buffer.from(refreshed.idToken.split('.')[1], 'base64url').toString('utf8'),
  ) as { email_verified?: boolean };
  if (lookupResult.users[0].emailVerified !== true || jwtPayload.email_verified !== true) {
    throw new Error(
      `Auth Emulator verification mismatch: accountEmailVerified=${lookupResult.users[0].emailVerified === true}, tokenEmailVerified=${jwtPayload.email_verified === true}`,
    );
  }
  return refreshed.idToken;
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
    const ownerToken = await platformOwnerToken();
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
