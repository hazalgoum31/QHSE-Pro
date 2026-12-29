import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  doc,
  deleteField,
  getDoc,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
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

/**
 * PHASE 1 REGRESSION TESTS
 *
 * These tests intentionally document and prove the CURRENT security gaps (SEC-01 .. SEC-09)
 * against the hardened Phase 1 `firestore.rules`.
 *
 * The previously documented privileged client writes must now fail; the trusted backend
 * callable operations are intentionally exercised in a separate integration test suite.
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

describe('Phase 1 — Privileged Subscription Writes Denied to Clients', () => {
  it('SEC-01 [CRITICAL GAP]: verified outsider can currently write/overwrite tenantMetrics directly', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: must remain denied; backend is the only authorized writer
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

  it('SEC-02a [CRITICAL GAP]: verified outsider can burn an available voucher without renewing any org', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: must remain denied; standalone voucher redemption is prohibited
    await assertFails(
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

    // BASELINE GAP: must remain denied; subscription changes require the backend transaction
    await assertFails(batch.commit());
  });

  it('SEC-03 [FIXED]: expired subscription blocks operational reads and writes even if status is stale', async () => {
    // Simulate a stale active status: expiry timestamp must remain the decisive access boundary.
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(
        doc(asFirestore(ctx), 'organizations', IDS.orgCExpired),
        { subscriptionStatus: 'active' },
        { merge: true },
      );
    });

    const expiredAdmin = authedDb(testEnv, IDENTITIES.expiredOrgCAdmin);
    // Keep the organization's own subscription metadata readable so renewal remains possible.
    await assertSucceeds(getDoc(doc(expiredAdmin, 'organizations', IDS.orgCExpired)));
    await assertFails(getDoc(doc(expiredAdmin, 'risks', IDS.riskC1)));
    await assertFails(
      updateDoc(doc(expiredAdmin, 'risks', IDS.riskC1), {
        reviewNote: 'Must be denied after subscription expiry',
        updatedAt: serverTimestamp(),
      })
    );

    // Positive control: a tenant whose access deadline is still in the future remains operational.
    const activeAdmin = authedDb(testEnv, IDENTITIES.orgAAdmin);
    await assertSucceeds(getDoc(doc(activeAdmin, 'risks', IDS.riskA1)));
    await assertSucceeds(
      updateDoc(doc(activeAdmin, 'risks', IDS.riskA1), {
        reviewNote: 'Active subscription remains operational',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-03 regression: organization profile updates accept the server-managed deadline field without allowing clients to change it', async () => {
    const activeAdmin = authedDb(testEnv, IDENTITIES.orgAAdmin);
    await assertSucceeds(
      updateDoc(doc(activeAdmin, 'organizations', IDS.orgA), {
        name: 'Alpha Industrial Updated',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('SEC-03 legacy compatibility: an active legacy org without subscriptionAccessUntil keeps billing metadata access but fails closed for operational data', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(
        doc(asFirestore(ctx), 'organizations', IDS.orgA),
        { subscriptionAccessUntil: deleteField() },
      );
    });

    const legacyAdmin = authedDb(testEnv, IDENTITIES.orgAAdmin);
    await assertSucceeds(getDoc(doc(legacyAdmin, 'organizations', IDS.orgA)));
    await assertSucceeds(
      updateDoc(doc(legacyAdmin, 'organizations', IDS.orgA), {
        name: 'Legacy Alpha Updated',
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(getDoc(doc(legacyAdmin, 'risks', IDS.riskA1)));
  });

  it('SEC-04 [HIGH GAP]: self-service trial org creation does not enforce 120-day expiry in rules', async () => {
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);

    // BASELINE GAP: must remain denied; organization onboarding is backend-only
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
