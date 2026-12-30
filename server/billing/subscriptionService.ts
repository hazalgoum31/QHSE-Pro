import { randomBytes } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { SubscriptionPlan } from '../../src/types/qhse';

export const TRIAL_DURATION_DAYS = 120;
export const CURRENT_TERMS_VERSION = '2026-1';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type BillingErrorCode =
  | 'UNAUTHENTICATED'
  | 'EMAIL_NOT_VERIFIED'
  | 'INVALID_INPUT'
  | 'PERMISSION_DENIED'
  | 'ORG_NOT_FOUND'
  | 'VOUCHER_NOT_FOUND'
  | 'VOUCHER_ALREADY_USED'
  | 'USER_ALREADY_ASSIGNED';

export class BillingError extends Error {
  public readonly code: BillingErrorCode;

  constructor(code: BillingErrorCode, message: string) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
  }
}

export interface VerifiedBillingCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName?: string;
}

export interface CreateTrialOrgInput {
  name: string;
  country?: string;
  phone?: string;
  expectedSites?: number;
  acceptedTerms: boolean;
  orgId?: string;
}

export interface CreateTrialOrgResult {
  orgId: string;
  slug: string;
  accessCode: string;
  metricId: string;
  plan: 'trial';
  subscriptionStatus: 'trial';
  subscriptionStartsAt: string;
  subscriptionExpiresAt: string;
  maxSites: number;
  annualPriceUsd: 0;
}

export interface RedeemVoucherInput {
  orgId: string;
  rawCode: string;
}

export interface RedeemVoucherResult {
  orgId: string;
  newSlug: string;
  newAccessCode: string;
  newExpiry: string;
  plan: SubscriptionPlan;
  maxSites: number;
  annualPriceUsd: number;
  metricId: string;
  voucherCode: string;
}

function assertVerifiedCaller(caller: VerifiedBillingCaller): string {
  if (!caller || typeof caller.uid !== 'string' || !caller.uid.trim()) {
    throw new BillingError('UNAUTHENTICATED', 'Authentication is required.');
  }
  if (!caller.emailVerified || !caller.email || !caller.email.includes('@')) {
    throw new BillingError('EMAIL_NOT_VERIFIED', 'A verified email address is required.');
  }
  return caller.email.trim().toLowerCase();
}

function randomAlphabet(len: number, alphabet: string): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function generateSecretSlug(): string {
  return `ws-${randomAlphabet(12, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
}

function generateAccessCode(): string {
  const a = randomAlphabet(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const b = randomAlphabet(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const c = randomAlphabet(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  return `QHSE-${a}-${b}-${c}`;
}

function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseIsoExpiryMs(raw: unknown): number | null {
  if (raw instanceof Timestamp) return raw.toMillis();
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const parsed = Date.parse(`${raw.slice(0, 10)}T00:00:00.000Z`);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * SEC-01 & SEC-04: Trusted server-side atomic creation of a self-service trial organization.
 * Strictly enforces a 120-day server-computed trial expiry using both legacy ISO strings and
 * authoritative Timestamp fields, initializes anonymous tenantMetrics, and binds the caller as admin.
 */
export async function createTrialOrganization(
  db: Firestore,
  caller: VerifiedBillingCaller,
  input: CreateTrialOrgInput,
  options?: { nowMs?: number }
): Promise<CreateTrialOrgResult> {
  const email = assertVerifiedCaller(caller);

  const cleanName = (input.name || '').trim().slice(0, 140);
  if (cleanName.length < 2) {
    throw new BillingError('INVALID_INPUT', 'Organization name must be at least 2 characters.');
  }
  if (!input.acceptedTerms) {
    throw new BillingError('INVALID_INPUT', 'Terms and Privacy Policy must be accepted.');
  }

  const orgId = input.orgId || `org-${randomAlphabet(10, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
  if (!/^[a-zA-Z0-9_-]{3,128}$/.test(orgId)) {
    throw new BillingError('INVALID_INPUT', 'Invalid orgId format.');
  }

  const maxSites = Math.max(1, Math.min(10, Math.round(Number(input.expectedSites ?? 5))));
  const slug = generateSecretSlug();
  const accessCode = generateAccessCode();
  const metricId = `mtr-${Date.now().toString(36)}-${randomAlphabet(8, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
  const nowMs = options?.nowMs ?? Date.now();
  const startsAtMs = nowMs;
  const expiresAtMs = nowMs + TRIAL_DURATION_DAYS * MS_PER_DAY;
  const subscriptionStartsAt = toIsoDate(startsAtMs);
  const subscriptionExpiresAt = toIsoDate(expiresAtMs);

  const orgRef = db.collection('organizations').doc(orgId);
  const dirRef = db.collection('orgDirectory').doc(slug);
  const metricRef = db.collection('tenantMetrics').doc(metricId);
  const userRef = db.collection('users').doc(caller.uid);

  await db.runTransaction(async (tx) => {
    const [existingOrg, existingDir, existingUser] = await Promise.all([
      tx.get(orgRef),
      tx.get(dirRef),
      tx.get(userRef),
    ]);

    if (existingOrg.exists) {
      throw new BillingError('INVALID_INPUT', `Organization "${orgId}" already exists.`);
    }
    if (existingDir.exists) {
      throw new BillingError('INVALID_INPUT', 'Generated organization slug collided; retry.');
    }
    if (existingUser.exists) {
      const userData = existingUser.data() ?? {};
      if (userData.orgId && userData.orgId !== 'unassigned') {
        throw new BillingError(
          'USER_ALREADY_ASSIGNED',
          'Caller already belongs to an organization.'
        );
      }
    }

    const nowTs = FieldValue.serverTimestamp();
    const displayName = (
      (existingUser.exists ? String(existingUser.data()?.displayName || '') : '') ||
      caller.displayName ||
      email.split('@')[0] ||
      'Admin'
    ).slice(0, 120);

    tx.create(orgRef, {
      name: cleanName,
      slug,
      accessCode,
      metricId,
      adminEmail: email,
      country: (input.country || '').trim().slice(0, 80),
      phone: (input.phone || '').trim().slice(0, 40),
      plan: 'trial',
      subscriptionStatus: 'trial',
      subscriptionStartsAt,
      subscriptionExpiresAt,
      subscriptionStartsAtTs: Timestamp.fromMillis(startsAtMs),
      subscriptionExpiresAtTs: Timestamp.fromMillis(expiresAtMs),
      maxSites,
      annualPriceUsd: 0,
      termsAcceptedAt: nowTs,
      termsVersion: CURRENT_TERMS_VERSION,
      ownerId: caller.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    tx.create(dirRef, {
      orgId,
      name: cleanName,
      slug,
      active: true,
      updatedAt: nowTs,
    });

    tx.create(metricRef, {
      plan: 'trial',
      subscriptionStatus: 'trial',
      expiresAt: subscriptionExpiresAt,
      maxSites,
      annualPriceUsd: 0,
      updatedAt: nowTs,
    });

    if (existingUser.exists) {
      tx.update(userRef, {
        orgId,
        role: 'admin',
        status: 'active',
        jobTitle: 'QHSE Organization Admin',
        siteIds: [],
        updatedAt: nowTs,
      });
    } else {
      tx.create(userRef, {
        orgId,
        email: email.slice(0, 160),
        displayName,
        jobTitle: 'QHSE Organization Admin',
        role: 'admin',
        status: 'active',
        siteIds: [],
        ownerId: caller.uid,
        createdAt: nowTs,
        updatedAt: nowTs,
      });
    }
  });

  return {
    orgId,
    slug,
    accessCode,
    metricId,
    plan: 'trial',
    subscriptionStatus: 'trial',
    subscriptionStartsAt,
    subscriptionExpiresAt,
    maxSites,
    annualPriceUsd: 0,
  };
}

/**
 * SEC-01, SEC-02a & SEC-02b: Trusted server-side atomic voucher redemption.
 * Strictly computes expiry from voucher.durationDays on the server, copies voucher plan/maxSites/price
 * verbatim, rotates slug/accessCode, updates anonymous tenantMetrics, and marks voucher redeemed
 * in a single Firestore Transaction.
 */
export async function redeemSubscriptionVoucherAtomic(
  db: Firestore,
  caller: VerifiedBillingCaller,
  input: RedeemVoucherInput,
  options?: { nowMs?: number }
): Promise<RedeemVoucherResult> {
  const email = assertVerifiedCaller(caller);

  const orgId = (input.orgId || '').trim();
  const code = (input.rawCode || '').trim().toUpperCase();
  if (!/^[a-zA-Z0-9_-]{3,128}$/.test(orgId)) {
    throw new BillingError('INVALID_INPUT', 'Invalid orgId.');
  }
  if (!code || !/^[A-Z0-9-]{4,64}$/.test(code)) {
    throw new BillingError('INVALID_INPUT', 'INVALID_VOUCHER');
  }

  const orgRef = db.collection('organizations').doc(orgId);
  const voucherRef = db.collection('subscriptionVouchers').doc(code);
  const userRef = db.collection('users').doc(caller.uid);
  const newSlug = generateSecretSlug();
  const newAccessCode = generateAccessCode();
  const nowMs = options?.nowMs ?? Date.now();

  return db.runTransaction<RedeemVoucherResult>(async (tx) => {
    const [orgSnap, voucherSnap, userSnap] = await Promise.all([
      tx.get(orgRef),
      tx.get(voucherRef),
      tx.get(userRef),
    ]);

    if (!orgSnap.exists) {
      throw new BillingError('ORG_NOT_FOUND', 'Organization not found.');
    }
    const org = orgSnap.data() ?? {};

    const isOrgAdmin =
      userSnap.exists &&
      userSnap.data()?.orgId === orgId &&
      userSnap.data()?.role === 'admin' &&
      userSnap.data()?.status === 'active';
    const isAdminEmail =
      typeof org.adminEmail === 'string' && org.adminEmail.toLowerCase() === email;

    if (!isOrgAdmin && !isAdminEmail) {
      throw new BillingError(
        'PERMISSION_DENIED',
        'Only an active organization administrator may redeem a subscription voucher.'
      );
    }

    if (!voucherSnap.exists) {
      throw new BillingError('VOUCHER_NOT_FOUND', 'VOUCHER_NOT_FOUND');
    }
    const voucher = voucherSnap.data() ?? {};
    if (voucher.status !== 'available') {
      throw new BillingError('VOUCHER_ALREADY_USED', 'VOUCHER_ALREADY_USED');
    }

    const durationDays = Number(voucher.durationDays);
    const maxSites = Number(voucher.maxSites);
    const annualPriceUsd = Number(voucher.annualPriceUsd);
    const plan = voucher.plan as SubscriptionPlan;
    if (
      !Number.isInteger(durationDays) ||
      durationDays < 1 ||
      durationDays > 1825 ||
      !Number.isInteger(maxSites) ||
      maxSites < 1 ||
      maxSites > 500 ||
      !Number.isFinite(annualPriceUsd) ||
      annualPriceUsd < 0 ||
      (plan !== 'trial' && plan !== 'annual' && plan !== 'enterprise')
    ) {
      throw new BillingError('INVALID_INPUT', 'INVALID_VOUCHER');
    }

    const currentExpiryMs =
      parseIsoExpiryMs(org.subscriptionExpiresAtTs) ?? parseIsoExpiryMs(org.subscriptionExpiresAt);
    const baseMs = currentExpiryMs !== null && currentExpiryMs > nowMs ? currentExpiryMs : nowMs;
    const newExpiryMs = baseMs + durationDays * MS_PER_DAY;
    const newExpiry = toIsoDate(newExpiryMs);

    const metricId =
      typeof org.metricId === 'string' && org.metricId.trim()
        ? org.metricId
        : `mtr-${Date.now().toString(36)}-${randomAlphabet(8, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
    const oldSlug = typeof org.slug === 'string' ? org.slug : '';

    const oldDirRef =
      oldSlug && oldSlug !== newSlug ? db.collection('orgDirectory').doc(oldSlug) : null;
    const oldDirSnap = oldDirRef ? await tx.get(oldDirRef) : null;
    const newDirRef = db.collection('orgDirectory').doc(newSlug);
    const metricRef = db.collection('tenantMetrics').doc(metricId);
    const nowTs = FieldValue.serverTimestamp();

    tx.update(voucherRef, {
      status: 'redeemed',
      redeemedAt: nowTs,
    });

    if (oldDirRef && oldDirSnap?.exists) {
      tx.delete(oldDirRef);
    }

    tx.set(newDirRef, {
      orgId,
      name: String(org.name || 'Organization').slice(0, 140),
      slug: newSlug,
      active: true,
      updatedAt: nowTs,
    });

    tx.update(orgRef, {
      plan,
      subscriptionStatus: 'active',
      subscriptionExpiresAt: newExpiry,
      subscriptionExpiresAtTs: Timestamp.fromMillis(newExpiryMs),
      maxSites,
      annualPriceUsd,
      lastVoucherCode: code,
      slug: newSlug,
      accessCode: newAccessCode,
      metricId,
      updatedAt: nowTs,
    });

    tx.set(metricRef, {
      plan,
      subscriptionStatus: 'active',
      expiresAt: newExpiry,
      maxSites,
      annualPriceUsd,
      updatedAt: nowTs,
    });

    return {
      orgId,
      newSlug,
      newAccessCode,
      newExpiry,
      plan,
      maxSites,
      annualPriceUsd,
      metricId,
      voucherCode: code,
    };
  });
}
