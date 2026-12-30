import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc, writeBatch } from 'firebase/firestore';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMULATOR_PROJECT_ID,
  assertEmulatorOnly,
  BackfillConsistencyError,
  createInventoryPreview,
  EmulatorGuardError,
  executeBackfill,
  FORBIDDEN_PRODUCTION_PROJECT_ID,
  getEmulatorAdminDb,
  type BackfillActor,
} from '../../server/backfill';
import { redeemSubscriptionVoucherAtomic } from '../../server/billing';
import {
  assertFails,
  assertSucceeds,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
  serverTimestamp,
} from './emulatorHelpers';

const PREVIEW_ACTOR: BackfillActor = {
  actorId: 'ops-preview-reader-01',
  role: 'PREVIEW_READER',
  email: 'preview@qhse-ops.example',
};

const MIGRATION_ACTOR: BackfillActor = {
  actorId: 'ops-migration-exec-01',
  role: 'MIGRATION_EXECUTOR',
  email: 'migrator@qhse-ops.example',
};

let testEnv: RulesTestEnvironment;
let adminDb: AdminFirestore;

async function seedExtraLegacyOrgs(): Promise<void> {
  const now = Timestamp.now();
  await adminDb.collection('organizations').doc('org-delta-legacy').set({
    name: 'Delta Legacy Co',
    slug: 'ws-delta-04',
    adminEmail: 'admin-d@delta.example',
    plan: 'annual',
    subscriptionStatus: 'active',
    subscriptionStartsAt: '2026-02-01',
    subscriptionExpiresAt: '2028-02-01',
    maxSites: 15,
    ownerId: 'uid-delta-admin',
    createdAt: now,
    updatedAt: now,
  });

  await adminDb.collection('organizations').doc('org-epsilon-invalid').set({
    name: 'Epsilon Malformed Date Co',
    slug: 'ws-epsilon-05',
    adminEmail: 'admin-e@epsilon.example',
    plan: 'trial',
    subscriptionStatus: 'trial',
    subscriptionStartsAt: '2026-01-01',
    subscriptionExpiresAt: 'not-a-valid-date',
    maxSites: 5,
    ownerId: 'uid-epsilon-admin',
    createdAt: now,
    updatedAt: now,
  });
}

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
  await seedExtraLegacyOrgs();
});

describe('Stage 8 Remediation — BF-02 (Inventory Consistency) & AT-01 (Admin SDK Atomic Executor)', () => {
  it('AT-01 [GUARD]: rejects missing FIRESTORE_EMULATOR_HOST, remote hosts, and production project IDs', () => {
    const originalHost = process.env.FIRESTORE_EMULATOR_HOST;
    try {
      expect(() => assertEmulatorOnly(FORBIDDEN_PRODUCTION_PROJECT_ID)).toThrow(EmulatorGuardError);
      expect(() => assertEmulatorOnly('prod-project-123')).toThrow(EmulatorGuardError);

      process.env.FIRESTORE_EMULATOR_HOST = 'firestore.googleapis.com:443';
      expect(() => assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID)).toThrow(EmulatorGuardError);

      delete process.env.FIRESTORE_EMULATOR_HOST;
      expect(() => assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID)).toThrow(EmulatorGuardError);
    } finally {
      if (originalHost !== undefined) {
        process.env.FIRESTORE_EMULATOR_HOST = originalHost;
      } else {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      }
    }
  });

  it('BF-02 [POSITIVE]: paginated snapshot with reconciliation succeeds cleanly and handles invalid legacy dates safely', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, {
      pageSize: 2,
      auditRunId: 'run-bf02-positive',
    });

    expect(snapshot.consistent).toBe(true);
    expect(snapshot.driftDetected).toBe(false);
    expect(snapshot.driftDetails).toEqual([]);
    expect(snapshot.pageCount).toBeGreaterThanOrEqual(3);
    expect(snapshot.totalScanned).toBe(5);
    expect(snapshot.eligibleCount).toBe(4);
    expect(snapshot.skippedCount).toBe(1);

    const invalidEntry = snapshot.entries.find((e) => e.orgId === 'org-epsilon-invalid');
    expect(invalidEntry?.eligible).toBe(false);
    expect(invalidEntry?.skipReason).toBe('INVALID_SUBSCRIPTION_EXPIRY');
  });

  it('BF-02 [NEGATIVE]: detects org subscription mutation during pagination and rejects execution of inconsistent report', async () => {
    let injected = false;
    const inconsistentSnapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, {
      pageSize: 2,
      auditRunId: 'run-bf02-mutated',
      hooks: {
        onAfterPageRead: async (pageIndex) => {
          if (pageIndex === 0 && !injected) {
            injected = true;
            await adminDb.collection('organizations').doc(IDS.orgA).update({
              subscriptionExpiresAt: '2028-06-30',
              updatedAt: Timestamp.now(),
            });
          }
        },
      },
    });

    expect(inconsistentSnapshot.consistent).toBe(false);
    expect(inconsistentSnapshot.driftDetected).toBe(true);
    expect(inconsistentSnapshot.driftDetails.some((d) => d.includes(`DRIFT_ORG_MUTATED:${IDS.orgA}`))).toBe(true);

    await expect(
      executeBackfill(adminDb, MIGRATION_ACTOR, inconsistentSnapshot, {
        runId: 'run-reject-inconsistent',
      })
    ).rejects.toThrow(BackfillConsistencyError);

    // Ensure zero orgs received backfill fields
    const orgASnap = await adminDb.collection('organizations').doc(IDS.orgA).get();
    expect(orgASnap.data()?.subscriptionBackfillVersion).toBeUndefined();
  });

  it('BF-02 [NEGATIVE]: detects org added before pagination cursor (DRIFT_ORG_ADDED) and rejects tampered or inconsistent manifestHash with zero writes', async () => {
    let added = false;
    const insertedOrgId = 'org-aaa-midscan';
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, {
      pageSize: 2,
      auditRunId: 'run-bf02-added-midscan',
      hooks: {
        onAfterPageRead: async (pageIndex) => {
          // Page 0 reads [org-alpha-test, org-beta-test]; inserting org-aaa-midscan places it
          // BEFORE the already-passed cursor so Pass 1 misses it and Pass 2 catches DRIFT_ORG_ADDED.
          if (pageIndex === 0 && !added) {
            added = true;
            const now = Timestamp.now();
            await adminDb.collection('organizations').doc(insertedOrgId).set({
              name: 'AAA Midscan Corp',
              slug: 'ws-aaa-00',
              adminEmail: 'admin-aaa@aaa.example',
              plan: 'trial',
              subscriptionStatus: 'trial',
              subscriptionStartsAt: '2026-12-01',
              subscriptionExpiresAt: '2027-04-01',
              maxSites: 5,
              ownerId: 'uid-aaa-admin',
              createdAt: now,
              updatedAt: now,
            });
          }
        },
      },
    });

    expect(snapshot.consistent).toBe(false);
    expect(snapshot.driftDetected).toBe(true);
    expect(snapshot.entries.some((e) => e.orgId === insertedOrgId)).toBe(false);
    expect(snapshot.driftDetails).toContain(`DRIFT_ORG_ADDED:${insertedOrgId}`);

    // Direct execution of inconsistent snapshot must fail
    await expect(
      executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, { runId: 'run-reject-added-drift' })
    ).rejects.toThrow(BackfillConsistencyError);

    // Even if someone tampers `consistent: true` without matching hash, execution rejects
    const forged = { ...snapshot, consistent: true, driftDetected: false, driftDetails: [] };
    await expect(
      executeBackfill(adminDb, MIGRATION_ACTOR, forged, { runId: 'run-forged-manifest' })
    ).rejects.toThrow(BackfillConsistencyError);

    // Prove ZERO backfill fields were written to any organization on rejection
    const allOrgsSnap = await adminDb.collection('organizations').get();
    for (const orgDoc of allOrgsSnap.docs) {
      const data = orgDoc.data();
      expect(data.subscriptionBackfillVersion).toBeUndefined();
      expect(data.subscriptionExpiresAtTs).toBeUndefined();
      expect(data.subscriptionStartsAtTs).toBeUndefined();
    }
  });

  it('AT-01 [POSITIVE & IDEMPOTENT]: atomic transaction updates orgs + execution records while preserving legacy fields and idempotency', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, { pageSize: 2 });
    expect(snapshot.consistent).toBe(true);

    const runId = 'run-at01-happy';
    const first = await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, { runId });
    expect(first.status).toBe('COMPLETED');
    expect(first.alreadyCompleted).toBe(false);
    expect(first.appliedOrgIds).toHaveLength(4);

    // Legacy fields preserved + new Timestamp fields populated
    const orgADoc = (await adminDb.collection('organizations').doc(IDS.orgA).get()).data()!;
    expect(orgADoc.name).toBe('Alpha Industrial Test');
    expect(orgADoc.slug).toBe('ws-alpha-secret-01');
    expect(orgADoc.subscriptionExpiresAt).toBe('2027-12-31');
    expect(orgADoc.subscriptionBackfillVersion).toBe(1);
    expect(orgADoc.subscriptionExpiresAtTs).toBeInstanceOf(Timestamp);

    // Replay same runId -> strictly idempotent
    const replaySameRun = await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, { runId });
    expect(replaySameRun.alreadyCompleted).toBe(true);
    expect(replaySameRun.appliedOrgIds).toEqual([]);

    // Second snapshot on already-backfilled orgs marks them ineligible (ALREADY_BACKFILLED)
    const snapshot2 = await createInventoryPreview(adminDb, PREVIEW_ACTOR, { pageSize: 2 });
    expect(snapshot2.eligibleCount).toBe(0);
    const secondRun = await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot2, {
      runId: 'run-at01-second',
    });
    expect(secondRun.appliedOrgIds).toEqual([]);
  });

  it('AT-01 [NEGATIVE — PARTIAL WRITE PREVENTION]: mid-transaction failure leaves zero partial writes on orgs or APPLIED records', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, { pageSize: 10 });

    const res = await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, {
      runId: 'run-at01-fault',
      stopPolicy: { maxFailures: 0, batchSize: 10 },
      hooks: {
        beforeOrgTransactionCommit: async (orgId) => {
          if (orgId === IDS.orgA) {
            throw new Error('INJECTED_MID_TX_ABORT');
          }
        },
      },
    });

    expect(res.status).toBe('STOPPED');
    expect(res.stopReason).toBe('FAILURE_THRESHOLD_EXCEEDED');
    expect(res.stoppedAtOrgId).toBe(IDS.orgA);
    expect(res.failedOrgIds).toContain(IDS.orgA);

    // Verify ZERO partial write on orgA
    const orgAData = (await adminDb.collection('organizations').doc(IDS.orgA).get()).data()!;
    expect(orgAData.subscriptionExpiresAtTs).toBeUndefined();
    expect(orgAData.subscriptionBackfillVersion).toBeUndefined();

    // Execution item must record FAILED, never APPLIED
    const itemSnap = await adminDb
      .collection('backfillRuns')
      .doc('run-at01-fault')
      .collection('items')
      .doc(IDS.orgA)
      .get();
    expect(itemSnap.data()?.status).toBe('FAILED');
  });

  it('AT-01 [NEGATIVE — CONCURRENCY CONFLICT]: concurrent renewal after snapshot causes CONFLICT and protects org', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, { pageSize: 10 });

    // Concurrent external write changes Org B before executor reaches it
    await adminDb.collection('organizations').doc(IDS.orgB).update({
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2029-01-01',
      annualPriceUsd: 900,
      updatedAt: Timestamp.now(),
    });

    const res = await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, {
      runId: 'run-at01-conflict',
      stopPolicy: { maxConflicts: 0 },
    });

    expect(res.status).toBe('STOPPED');
    expect(res.stopReason).toBe('CONFLICT_DETECTED');
    expect(res.conflictedOrgIds).toContain(IDS.orgB);

    // Org B must preserve concurrent renewal untouched and have NO backfill version
    const orgBData = (await adminDb.collection('organizations').doc(IDS.orgB).get()).data()!;
    expect(orgBData.subscriptionExpiresAt).toBe('2029-01-01');
    expect(orgBData.annualPriceUsd).toBe(900);
    expect(orgBData.subscriptionBackfillVersion).toBeUndefined();
  });

  it('COMPATIBILITY: backfilled org admin can rotate profile/link via client SDK, client billing writes fail, and server voucher redemption succeeds', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_ACTOR, { pageSize: 10 });
    await executeBackfill(adminDb, MIGRATION_ACTOR, snapshot, { runId: 'run-compat-01' });

    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);

    // Profile / slug rotation remains compatible via client SDK
    await assertSucceeds(
      updateDoc(doc(adminA, 'organizations', IDS.orgA), {
        name: 'Alpha Industrial Renamed',
        updatedAt: serverTimestamp(),
      })
    );

    // Direct Client SDK voucher redemption is blocked (SEC-02b)
    const batch = writeBatch(adminA);
    batch.update(doc(adminA, 'subscriptionVouchers', IDS.voucherAvail), {
      status: 'redeemed',
      redeemedAt: serverTimestamp(),
    });
    batch.update(doc(adminA, 'organizations', IDS.orgA), {
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2028-12-31',
      maxSites: 25,
      annualPriceUsd: 900,
      lastVoucherCode: IDS.voucherAvail,
      updatedAt: serverTimestamp(),
    });
    await assertFails(batch.commit());

    // Trusted server-side voucher redemption succeeds seamlessly on backfilled org
    const fixedNowMs = Date.parse('2026-12-30T00:00:00.000Z');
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

    const orgAData = (await adminDb.collection('organizations').doc(IDS.orgA).get()).data()!;
    expect(orgAData.subscriptionExpiresAtTs).toBeInstanceOf(Timestamp);
    expect(orgAData.subscriptionExpiresAt).toBe(redeemed.newExpiry);

    const metricData = (
      await adminDb.collection('tenantMetrics').doc(redeemed.metricId).get()
    ).data()!;
    expect(metricData.expiresAt).toBe(redeemed.newExpiry);
    expect(metricData.annualPriceUsd).toBe(900);

    // Client SDK CANNOT tamper with subscriptionExpiresAtTs or subscriptionBackfillVersion directly
    await assertFails(
      updateDoc(doc(adminA, 'organizations', IDS.orgA), {
        subscriptionBackfillVersion: 99,
        updatedAt: serverTimestamp(),
      })
    );

    // Direct Client SDK trial creation is blocked (SEC-04)
    const outsider = authedDb(testEnv, IDENTITIES.outsiderVerified);
    await assertFails(
      setDoc(doc(outsider, 'organizations', 'org-forged-ts'), {
        name: 'Forged TS Corp',
        slug: 'ws-forged-ts',
        adminEmail: IDENTITIES.outsiderVerified.email,
        plan: 'trial',
        subscriptionStatus: 'trial',
        subscriptionStartsAt: '2026-12-29',
        subscriptionExpiresAt: '2027-04-28',
        maxSites: 5,
        subscriptionBackfillVersion: 1,
        termsAcceptedAt: serverTimestamp(),
        ownerId: IDENTITIES.outsiderVerified.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );
  });
});
