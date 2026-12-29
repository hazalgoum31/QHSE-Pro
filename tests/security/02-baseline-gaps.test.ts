import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  asFirestore,
  assertSucceeds,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
  serverTimestamp,
} from './emulatorHelpers';

/**
 * PHASE 0 BASELINE CHARACTERIZATION TESTS
 *
 * These tests intentionally document and prove the CURRENT security gaps (SEC-01 .. SEC-09)
 * against the untouched Phase 0 `firestore.rules`.
 *
 * In Phase 1 & Phase 2, every `assertSucceeds` marked with `BASELINE GAP` below MUST flip to
 * `assertFails` (or be handled exclusively via Cloud Functions) before production release.
 */
let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
});

describe('Phase 0 Baseline — Documented Security Gaps (Expected to Flip to Denied in Phase 1/2)', () => {
  it('SEC-01 [CRITICAL GAP]: verified outsider can currently write/overwrite tenantMetrics directly', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: currently succeeds; Phase 1 MUST assertFails after backend migration
    await assertSucceeds(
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

  it('SEC-02a [CRITICAL GAP]: verified outsider can burn an available voucher without renewing any org', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: currently succeeds standalone; Phase 1 MUST assertFails (Backend-only)
    await assertSucceeds(
      updateDoc(doc(outsider, 'subscriptionVouchers', IDS.voucherAvail), {
        status: 'redeemed',
        redeemedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-02b [CRITICAL GAP]: org admin redeeming a voucher can tamper subscriptionExpiresAt and annualPriceUsd', async () => {
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    const batch = writeBatch(adminA);

    batch.update(doc(adminA, 'subscriptionVouchers', IDS.voucherAvail), {
      status: 'redeemed',
      redeemedAt: serverTimestamp(),
    });
    batch.update(doc(adminA, 'organizations', IDS.orgA), {
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2099-12-31', // Tampered: voucher was only 365 days
      maxSites: 25,
      annualPriceUsd: 0, // Tampered: voucher was 900 USD
      lastVoucherCode: IDS.voucherAvail,
      updatedAt: serverTimestamp(),
    });

    // BASELINE GAP: currently succeeds; Phase 1 MUST assertFails (Backend Transaction only)
    await assertSucceeds(batch.commit());
  });

  it('SEC-03 [CRITICAL GAP]: user of an expired organization can still read and write operational data via API', async () => {
    const expiredAdmin = authedDb(testEnv, IDENTITIES.expiredOrgCAdmin);

    // BASELINE GAP: hasActiveProfile() only checks user status, not org subscription; Phase 2 MUST assertFails
    await assertSucceeds(getDoc(doc(expiredAdmin, 'risks', IDS.riskC1)));
    await assertSucceeds(
      updateDoc(doc(expiredAdmin, 'risks', IDS.riskC1), {
        reviewNote: 'Written while org subscription is expired',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-04 [HIGH GAP]: self-service trial org creation does not enforce 120-day expiry in rules', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: currently succeeds with 2099 expiry; Phase 1 MUST move to Cloud Function
    await assertSucceeds(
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

  it('SEC-08 [MEDIUM GAP]: site_manager can currently close an incident in rules despite UI RBAC restriction', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    // BASELINE GAP: rbac.ts restricts canCloseIncident to admin, but rules allow status='closed'
    await assertSucceeds(
      updateDoc(doc(mgr, 'incidents', IDS.incidentA1), {
        status: 'closed',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-09 [MEDIUM GAP]: orgRequests accepts unauthenticated writes and polls allow duplicate votes', async () => {
    const anon = asFirestore(testEnv.unauthenticatedContext());
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    // BASELINE GAP: unauthenticated spam vector
    await assertSucceeds(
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

    // BASELINE GAP: same user can submit multiple anonymous poll responses
    await assertSucceeds(
      addDoc(collection(mgr, 'platformPollResponses'), {
        pollId: IDS.pollActive,
        optionIndex: 0,
        createdAt: serverTimestamp(),
      })
    );
    await assertSucceeds(
      addDoc(collection(mgr, 'platformPollResponses'), {
        pollId: IDS.pollActive,
        optionIndex: 0,
        createdAt: serverTimestamp(),
      })
    );
  });
});
