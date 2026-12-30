import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { ALLOWED_EMULATOR_PROJECT_ID, getEmulatorAdminDb } from '../../server/backfill';
import {
  BillingError,
  createTrialOrganization,
  redeemSubscriptionVoucherAtomic,
  TRIAL_DURATION_DAYS,
} from '../../server/billing';
import {
  asFirestore,
  assertFails,
  assertSucceeds,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
  serverTimestamp,
} from './emulatorHelpers';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * HARDENED SECURITY REGRESSION TESTS (SEC-01 .. SEC-09)
 *
 * Every previously documented baseline gap MUST be denied by Firestore Security Rules
 * (`assertFails`), and privileged subscription mutations MUST pass exclusively through
 * the server-side Admin SDK billing service (`server/billing/`).
 */
let testEnv: RulesTestEnvironment;
let adminDb: AdminFirestore;

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
  adminDb = getEmulatorAdminDb(ALLOWED_EMULATOR_PROJECT_ID);
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
});

describe('Security Regression Suite — Hardened Rules & Server Billing (SEC-01 .. SEC-09)', () => {
  it('SEC-01 [FIXED]: verified outsider cannot write/overwrite tenantMetrics directly', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    await assertFails(
      setDoc(doc(outsider, 'tenantMetrics', IDS.metricA), {
        plan: 'enterprise',
        subscriptionStatus: 'active',
        expiresAt: '2099-12-31',
        maxSites: 500,
        annualPriceUsd: 999999,
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-02a [FIXED]: verified outsider cannot read or burn an available voucher directly', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    await assertFails(getDoc(doc(outsider, 'subscriptionVouchers', IDS.voucherAvail)));
    await assertFails(
      updateDoc(doc(outsider, 'subscriptionVouchers', IDS.voucherAvail), {
        status: 'redeemed',
        redeemedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-02b [FIXED]: org admin cannot redeem vouchers or tamper subscription fields via client SDK', async () => {
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    const batch = writeBatch(adminA);

    batch.update(doc(adminA, 'subscriptionVouchers', IDS.voucherAvail), {
      status: 'redeemed',
      redeemedAt: serverTimestamp(),
    });
    batch.update(doc(adminA, 'organizations', IDS.orgA), {
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2099-12-31',
      maxSites: 25,
      annualPriceUsd: 0,
      lastVoucherCode: IDS.voucherAvail,
      updatedAt: serverTimestamp(),
    });

    await assertFails(batch.commit());
  });

  it('SEC-03 [FIXED]: user of an expired organization cannot read or write operational data', async () => {
    const expiredAdmin = authedDb(testEnv, IDENTITIES.expiredOrgCAdmin);

    await assertFails(getDoc(doc(expiredAdmin, 'risks', IDS.riskC1)));
    await assertFails(
      updateDoc(doc(expiredAdmin, 'risks', IDS.riskC1), {
        reviewNote: 'Written while org subscription is expired',
        updatedAt: serverTimestamp(),
      })
    );

    // Organization doc itself remains readable so the client can render the renewal lock screen
    await assertSucceeds(getDoc(doc(expiredAdmin, 'organizations', IDS.orgCExpired)));
  });

  it('SEC-04 [FIXED]: client SDK cannot create self-service trial organizations directly', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    await assertFails(
      setDoc(doc(outsider, 'organizations', 'org-trial-forever'), {
        name: 'Forever Trial Corp',
        slug: 'ws-forever-01',
        adminEmail: IDENTITIES.outsiderVerified.email,
        plan: 'trial',
        subscriptionStatus: 'trial',
        subscriptionStartsAt: '2026-12-29',
        subscriptionExpiresAt: '2099-12-31',
        maxSites: 10,
        annualPriceUsd: 0,
        termsAcceptedAt: serverTimestamp(),
        termsVersion: '2026-1',
        ownerId: IDENTITIES.outsiderVerified.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-08 [FIXED]: site_manager cannot close an incident', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    await assertFails(
      updateDoc(doc(mgr, 'incidents', IDS.incidentA1), {
        status: 'closed',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-09 [FIXED]: orgRequests rejects unauthenticated writes and polls enforce one anonymous vote per user', async () => {
    const anon = asFirestore(testEnv.unauthenticatedContext());
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    await assertFails(
      setDoc(doc(anon, 'orgRequests', 'req-anon-spam'), {
        orgName: 'Spam Org',
        slugWanted: 'spam-org',
        contactName: 'Bot',
        adminEmail: 'bot@spam.example',
        expectedSites: 5,
        status: 'pending',
        createdAt: serverTimestamp(),
      })
    );

    // Standalone anonymous response without the atomic vote marker must fail
    await assertFails(
      addDoc(collection(mgr, 'platformPollResponses'), {
        pollId: IDS.pollActive,
        optionIndex: 0,
        createdAt: serverTimestamp(),
      })
    );

    const voteMarkerRef = doc(
      mgr,
      'platformPollVotes',
      IDS.pollActive,
      'voters',
      IDENTITIES.orgASiteManager1.uid
    );

    // First batched vote (response + write-once marker) succeeds
    const firstVote = writeBatch(mgr);
    firstVote.set(doc(collection(mgr, 'platformPollResponses')), {
      pollId: IDS.pollActive,
      optionIndex: 0,
      createdAt: serverTimestamp(),
    });
    firstVote.set(voteMarkerRef, { createdAt: serverTimestamp() });
    await assertSucceeds(firstVote.commit());

    // Vote markers are strictly unreadable even by the voter to preserve anonymity
    await assertFails(getDoc(voteMarkerRef));

    // Second vote from the same user must fail (duplicate blocked)
    const duplicateVote = writeBatch(mgr);
    duplicateVote.set(doc(collection(mgr, 'platformPollResponses')), {
      pollId: IDS.pollActive,
      optionIndex: 1,
      createdAt: serverTimestamp(),
    });
    duplicateVote.set(voteMarkerRef, { createdAt: serverTimestamp() });
    await assertFails(duplicateVote.commit());
  });

  it('SERVER BILLING [POSITIVE]: createTrialOrganization enforces 120-day expiry, maxSites <= 10, and tenantMetrics', async () => {
    const fixedNowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const expectedExpiryMs = fixedNowMs + TRIAL_DURATION_DAYS * MS_PER_DAY;
    const expectedExpiry = new Date(expectedExpiryMs).toISOString().slice(0, 10);

    const result = await createTrialOrganization(
      adminDb,
      {
        uid: IDENTITIES.outsiderVerified.uid,
        email: IDENTITIES.outsiderVerified.email,
        emailVerified: true,
        displayName: 'Outsider Trial Admin',
      },
      {
        name: 'Verified Trial Org',
        expectedSites: 50,
        acceptedTerms: true,
      },
      { nowMs: fixedNowMs }
    );

    expect(result.plan).toBe('trial');
    expect(result.subscriptionStatus).toBe('trial');
    expect(result.maxSites).toBe(10);
    expect(result.annualPriceUsd).toBe(0);
    expect(result.subscriptionExpiresAt).toBe(expectedExpiry);

    const orgData = (await adminDb.collection('organizations').doc(result.orgId).get()).data()!;
    expect(orgData.subscriptionExpiresAtTs).toBeInstanceOf(Timestamp);
    expect((orgData.subscriptionExpiresAtTs as Timestamp).toMillis()).toBe(expectedExpiryMs);

    const metricData = (await adminDb.collection('tenantMetrics').doc(result.metricId).get()).data()!;
    expect(metricData.expiresAt).toBe(expectedExpiry);
    expect(metricData.maxSites).toBe(10);
    expect(metricData.annualPriceUsd).toBe(0);
  });

  it('SERVER BILLING [POSITIVE & NEGATIVE]: redeemSubscriptionVoucherAtomic enforces server price/duration and blocks replay or outsiders', async () => {
    const fixedNowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const baseMs = Date.parse('2027-12-31T00:00:00.000Z');
    const expectedExpiryMs = baseMs + 365 * MS_PER_DAY;
    const expectedExpiry = new Date(expectedExpiryMs).toISOString().slice(0, 10);

    // Outsider cannot redeem another org's voucher
    await expect(
      redeemSubscriptionVoucherAtomic(
        adminDb,
        {
          uid: IDENTITIES.outsiderVerified.uid,
          email: IDENTITIES.outsiderVerified.email,
          emailVerified: true,
        },
        { orgId: IDS.orgA, rawCode: IDS.voucherAvail },
        { nowMs: fixedNowMs }
      )
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    // Org A admin redeems atomically with exact voucher terms
    const redeemed = await redeemSubscriptionVoucherAtomic(
      adminDb,
      {
        uid: IDENTITIES.orgAAdmin.uid,
        email: IDENTITIES.orgAAdmin.email,
        emailVerified: true,
      },
      { orgId: IDS.orgA, rawCode: IDS.voucherAvail },
      { nowMs: fixedNowMs }
    );

    expect(redeemed.plan).toBe('annual');
    expect(redeemed.maxSites).toBe(25);
    expect(redeemed.annualPriceUsd).toBe(900);
    expect(redeemed.newExpiry).toBe(expectedExpiry);

    const orgData = (await adminDb.collection('organizations').doc(IDS.orgA).get()).data()!;
    expect(orgData.subscriptionExpiresAt).toBe(expectedExpiry);
    expect((orgData.subscriptionExpiresAtTs as Timestamp).toMillis()).toBe(expectedExpiryMs);
    expect(orgData.annualPriceUsd).toBe(900);
    expect(orgData.maxSites).toBe(25);

    const voucherData = (
      await adminDb.collection('subscriptionVouchers').doc(IDS.voucherAvail).get()
    ).data()!;
    expect(voucherData.status).toBe('redeemed');

    const metricData = (
      await adminDb.collection('tenantMetrics').doc(redeemed.metricId).get()
    ).data()!;
    expect(metricData.expiresAt).toBe(expectedExpiry);
    expect(metricData.annualPriceUsd).toBe(900);
    expect(metricData.maxSites).toBe(25);

    // Replay of already-redeemed voucher fails strictly
    await expect(
      redeemSubscriptionVoucherAtomic(
        adminDb,
        {
          uid: IDENTITIES.orgAAdmin.uid,
          email: IDENTITIES.orgAAdmin.email,
          emailVerified: true,
        },
        { orgId: IDS.orgA, rawCode: IDS.voucherAvail },
        { nowMs: fixedNowMs }
      )
    ).rejects.toBeInstanceOf(BillingError);
    await expect(
      redeemSubscriptionVoucherAtomic(
        adminDb,
        {
          uid: IDENTITIES.orgAAdmin.uid,
          email: IDENTITIES.orgAAdmin.email,
          emailVerified: true,
        },
        { orgId: IDS.orgA, rawCode: IDS.voucherAvail },
        { nowMs: fixedNowMs }
      )
    ).rejects.toMatchObject({ code: 'VOUCHER_ALREADY_USED' });
  });
});
