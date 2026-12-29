import { randomBytes } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';

const app = initializeApp();
const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID;
if (!DATABASE_ID) throw new Error('FIRESTORE_DATABASE_ID must be configured.');
const REGION = process.env.FUNCTIONS_REGION;
if (!REGION) throw new Error('FUNCTIONS_REGION must be explicitly configured; production region must be verified before deployment.');
const db = getFirestore(app, DATABASE_ID);

type Plan = 'trial' | 'annual' | 'enterprise';
type SubscriptionStatus = 'active' | 'trial' | 'expired' | 'suspended';

function token(length = 12): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(randomBytes(length), (byte) => alphabet[byte % alphabet.length]).join('');
}
function slug(): string { return 'ws-' + token(12); }
function accessCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = (n: number) => Array.from(randomBytes(n), (byte) => alphabet[byte % alphabet.length]).join('');
  return 'QHSE-' + part(4) + '-' + part(4) + '-' + part(4);
}
function voucherCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = (n: number) => Array.from(randomBytes(n), (byte) => alphabet[byte % alphabet.length]).join('');
  return 'KEY-' + part(4) + '-' + part(4) + '-' + part(4);
}
function today(): string { return new Date().toISOString().slice(0, 10); }
function addDays(base: string, days: number): string {
  const date = new Date(base.slice(0, 10) + 'T00:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
function subscriptionAccessUntil(expiresAt: string): Timestamp {
  return Timestamp.fromDate(new Date(addDays(expiresAt, 1) + 'T00:00:00.000Z'));
}
function verified(request: CallableRequest<unknown>): { uid: string; email: string } {
  const email = String(request.auth?.token.email || '').toLowerCase();
  if (!request.auth || request.auth.token.email_verified !== true || !email) {
    throw new HttpsError('unauthenticated', 'A verified account is required.');
  }
  return { uid: request.auth.uid, email };
}
async function platformOwner(uid: string, email: string): Promise<void> {
  if (email === 'hamouda14250@gmail.com') return;
  if (!(await db.doc('admins/' + uid).get()).exists) {
    throw new HttpsError('permission-denied', 'Platform Owner permission is required.');
  }
}
function isPlan(value: unknown): value is Plan {
  return value === 'trial' || value === 'annual' || value === 'enterprise';
}
function writeTenantMetrics(
  transaction: FirebaseFirestore.Transaction,
  metricId: string,
  metric: { plan: Plan; subscriptionStatus: SubscriptionStatus; expiresAt: string; maxSites: number; annualPriceUsd: number }
): void {
  // Internal helper: deliberately not exposed as a callable endpoint.
  transaction.set(db.doc('tenantMetrics/' + metricId), { ...metric, updatedAt: FieldValue.serverTimestamp() });
}

export const createSelfServiceOrganization = onCall({ region: REGION }, async (request) => {
  const { uid, email } = verified(request);
  const input = (request.data || {}) as Record<string, unknown>;
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 140) : '';
  const country = typeof input.country === 'string' ? input.country.trim().slice(0, 80) : '';
  const phone = typeof input.phone === 'string' ? input.phone.trim().slice(0, 40) : '';
  const requestedSites = Number(input.expectedSites ?? 5);
  if (name.length < 2 || !Number.isFinite(requestedSites)) {
    throw new HttpsError('invalid-argument', 'Organization name and expected site count are required.');
  }
  const maxSites = Math.max(1, Math.min(10, Math.round(requestedSites)));
  const orgId = 'org-' + token(10);
  const newSlug = slug();
  const newAccessCode = accessCode();
  const metricId = 'mtr-' + token(16);
  const startsAt = today();
  const expiresAt = addDays(startsAt, 120);
  const profileRef = db.doc('users/' + uid);
  const orgRef = db.doc('organizations/' + orgId);
  const directoryRef = db.doc('orgDirectory/' + newSlug);
  let displayName = String(request.auth?.token.name || email.split('@')[0] || 'Admin').slice(0, 120);
  let createdAt: unknown = FieldValue.serverTimestamp();

  await db.runTransaction(async (tx) => {
    const [profileSnap, directorySnap] = await Promise.all([tx.get(profileRef), tx.get(directoryRef)]);
    if (directorySnap.exists) throw new HttpsError('aborted', 'Could not allocate organization link. Retry.');
    if (profileSnap.exists) {
      const existing = profileSnap.data() || {};
      const assignedOrg = String(existing.orgId || '');
      if (assignedOrg && assignedOrg !== 'unassigned' && assignedOrg !== 'platform') {
        throw new HttpsError('already-exists', 'This account is already assigned to an organization.');
      }
      if (existing.status === 'suspended') throw new HttpsError('permission-denied', 'Suspended accounts cannot create an organization.');
      displayName = String(existing.displayName || displayName).slice(0, 120);
      createdAt = existing.createdAt || createdAt;
    }
    const now = FieldValue.serverTimestamp();
    tx.create(orgRef, {
      name, slug: newSlug, accessCode: newAccessCode, metricId, adminEmail: email, country, phone,
      plan: 'trial', subscriptionStatus: 'trial', subscriptionStartsAt: startsAt,
      subscriptionExpiresAt: expiresAt, subscriptionAccessUntil: subscriptionAccessUntil(expiresAt),
      maxSites, annualPriceUsd: 0,
      termsAcceptedAt: now, termsVersion: '2026-1', ownerId: uid, createdAt: now, updatedAt: now
    });
    tx.create(directoryRef, { orgId, name, slug: newSlug, active: true, updatedAt: now });
    writeTenantMetrics(tx, metricId, {
      plan: 'trial', subscriptionStatus: 'trial', expiresAt, maxSites, annualPriceUsd: 0
    });
    tx.set(profileRef, {
      orgId, email, displayName, jobTitle: 'QHSE Organization Admin', role: 'admin',
      status: 'active', siteIds: [], ownerId: uid, createdAt, updatedAt: now
    });
  });

  const date = today();
  return {
    organization: {
      id: orgId, name, slug: newSlug, accessCode: newAccessCode, metricId, adminEmail: email,
      country, phone, plan: 'trial', subscriptionStatus: 'trial', subscriptionStartsAt: startsAt,
      subscriptionExpiresAt: expiresAt, maxSites, annualPriceUsd: 0, termsAcceptedAt: date,
      termsVersion: '2026-1', ownerId: uid, createdAt: date, updatedAt: date
    },
    profile: {
      id: uid, orgId, email, displayName, jobTitle: 'QHSE Organization Admin', role: 'admin',
      status: 'active', siteIds: [], ownerId: uid, createdAt: date, updatedAt: date
    }
  };
});

export const createSubscriptionVouchers = onCall({ region: REGION }, async (request) => {
  const { uid, email } = verified(request);
  await platformOwner(uid, email);
  const input = (request.data || {}) as Record<string, unknown>;
  const count = Number(input.count);
  const maxSites = Number(input.maxSites);
  const durationDays = Number(input.durationDays);
  const annualPriceUsd = Number(input.annualPriceUsd);
  if (!isPlan(input.plan) || !Number.isInteger(count) || count < 1 || count > 10 ||
      !Number.isInteger(maxSites) || maxSites < 1 || maxSites > 500 ||
      !Number.isInteger(durationDays) || durationDays < 1 || durationDays > 1825 ||
      !Number.isFinite(annualPriceUsd) || annualPriceUsd < 0 || annualPriceUsd > 100000000) {
    throw new HttpsError('invalid-argument', 'Voucher parameters are outside the allowed limits.');
  }
  const codes = Array.from({ length: count }, voucherCode);
  const refs = codes.map((code) => db.doc('subscriptionVouchers/' + code));
  await db.runTransaction(async (tx) => {
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    if (snapshots.some((snapshot) => snapshot.exists)) throw new HttpsError('aborted', 'Voucher collision; retry.');
    refs.forEach((ref) => tx.create(ref, {
      plan: input.plan, maxSites, durationDays, annualPriceUsd, status: 'available',
      createdAt: FieldValue.serverTimestamp()
    }));
  });
  return { codes };
});

export const deleteSubscriptionVoucher = onCall({ region: REGION }, async (request) => {
  const { uid, email } = verified(request);
  await platformOwner(uid, email);
  const input = (request.data || {}) as Record<string, unknown>;
  const code = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
  if (!/^KEY-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    throw new HttpsError('invalid-argument', 'Invalid voucher code.');
  }
  await db.runTransaction(async (tx) => {
    const ref = db.doc('subscriptionVouchers/' + code);
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Voucher not found.');
    if (snap.get('status') !== 'available') throw new HttpsError('failed-precondition', 'Redeemed vouchers cannot be deleted.');
    tx.delete(ref);
  });
  return { deleted: true };
});

export const redeemSubscriptionVoucher = onCall({ region: REGION }, async (request) => {
  const { uid, email } = verified(request);
  const input = (request.data || {}) as Record<string, unknown>;
  const orgId = typeof input.orgId === 'string' ? input.orgId : '';
  const code = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
  if (!/^org-[A-Za-z0-9_-]{1,120}$/.test(orgId) ||
      !/^KEY-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    throw new HttpsError('invalid-argument', 'Invalid organization or voucher identifier.');
  }
  const userRef = db.doc('users/' + uid);
  const orgRef = db.doc('organizations/' + orgId);
  const voucherRef = db.doc('subscriptionVouchers/' + code);
  const newSlug = slug();
  const newAccessCode = accessCode();
  const newDirectoryRef = db.doc('orgDirectory/' + newSlug);
  let result: {
    newSlug: string; newAccessCode: string; newExpiry: string; plan: Plan;
    maxSites: number; annualPriceUsd: number; metricId: string
  } | undefined;

  await db.runTransaction(async (tx) => {
    const [userSnap, orgSnap, voucherSnap, newDirSnap] = await Promise.all([
      tx.get(userRef), tx.get(orgRef), tx.get(voucherRef), tx.get(newDirectoryRef)
    ]);
    if (!userSnap.exists || !orgSnap.exists) throw new HttpsError('not-found', 'Organization or user profile not found.');
    if (!voucherSnap.exists) throw new HttpsError('not-found', 'Voucher not found.');
    if (newDirSnap.exists) throw new HttpsError('aborted', 'Could not allocate a new organization link; retry.');
    const profile = userSnap.data() || {};
    const org = orgSnap.data() || {};
    const voucher = voucherSnap.data() || {};
    if (profile.orgId !== orgId || profile.role !== 'admin' || profile.status !== 'active' ||
        String(org.adminEmail || '').toLowerCase() !== email) {
      throw new HttpsError('permission-denied', 'Only the active organization administrator can redeem a voucher.');
    }
    if (voucher.status !== 'available' || !isPlan(voucher.plan)) {
      throw new HttpsError('failed-precondition', 'Voucher is unavailable or already redeemed.');
    }
    const maxSites = Number(voucher.maxSites);
    const durationDays = Number(voucher.durationDays);
    const annualPriceUsd = Number(voucher.annualPriceUsd);
    if (!Number.isInteger(maxSites) || maxSites < 1 || maxSites > 500 ||
        !Number.isInteger(durationDays) || durationDays < 1 || durationDays > 1825 ||
        !Number.isFinite(annualPriceUsd) || annualPriceUsd < 0) {
      throw new HttpsError('failed-precondition', 'Voucher data is invalid.');
    }
    const date = today();
    const oldExpiry = typeof org.subscriptionExpiresAt === 'string' ? org.subscriptionExpiresAt : '';
    const newExpiry = addDays(oldExpiry >= date ? oldExpiry : date, durationDays);
    const metricId = typeof org.metricId === 'string' && org.metricId ? org.metricId : 'mtr-' + token(16);
    const oldSlug = typeof org.slug === 'string' ? org.slug : '';
    const oldDirRef = oldSlug ? db.doc('orgDirectory/' + oldSlug) : null;
    const oldDirSnap = oldDirRef ? await tx.get(oldDirRef) : null;

    tx.update(voucherRef, { status: 'redeemed', redeemedAt: FieldValue.serverTimestamp() });
    tx.update(orgRef, {
      plan: voucher.plan, subscriptionStatus: 'active', subscriptionExpiresAt: newExpiry,
      subscriptionAccessUntil: subscriptionAccessUntil(newExpiry),
      maxSites, annualPriceUsd, lastVoucherCode: code, slug: newSlug, accessCode: newAccessCode,
      metricId, updatedAt: FieldValue.serverTimestamp()
    });
    tx.create(newDirectoryRef, {
      orgId, name: String(org.name || ''), slug: newSlug, active: true,
      updatedAt: FieldValue.serverTimestamp()
    });
    if (oldDirRef && oldDirSnap?.exists && oldDirSnap.get('orgId') === orgId) tx.delete(oldDirRef);
    writeTenantMetrics(tx, metricId, {
      plan: voucher.plan, subscriptionStatus: 'active', expiresAt: newExpiry, maxSites, annualPriceUsd
    });
    result = { newSlug, newAccessCode, newExpiry, plan: voucher.plan, maxSites, annualPriceUsd, metricId };
  });
  if (!result) throw new HttpsError('internal', 'Voucher redemption did not complete.');
  return result;
});
