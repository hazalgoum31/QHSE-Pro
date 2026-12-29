import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, getDocs, collection, setDoc, updateDoc } from 'firebase/firestore';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import { appendSystemAuditEvent } from '../../server/backfill/auditLog';
import {
  ALLOWED_EMULATOR_PROJECT_ID,
  attemptDeleteAuditLog,
  attemptModifyAuditLog,
  BackfillAuditImmutableError,
  BackfillAuthorizationError,
  BackfillRunStateError,
  createInventoryPreview,
  executeBackfill,
  executeRollback,
  getEmulatorAdminDb,
  readAuditLogs,
  resumeBackfill,
  resumeRollback,
  type BackfillActor,
} from '../../server/backfill';
import {
  assertFails,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
  createTestBackfillActor,
} from './emulatorHelpers';

let PREVIEW_READER: BackfillActor;
let MIGRATION_EXECUTOR: BackfillActor;
let ROLLBACK_EXECUTOR: BackfillActor;
let AUDIT_READER: BackfillActor;

let testEnv: RulesTestEnvironment;
let adminDb: AdminFirestore;

async function seedFiveEligibleOrgs(prefix = 'org-rec'): Promise<string[]> {
  const now = Timestamp.now();
  const extraIds = [1, 2, 3, 4, 5].map((n) => `${prefix}-${String(n).padStart(2, '0')}`);
  for (const id of extraIds) {
    await adminDb.collection('organizations').doc(id).set({
      name: `Recovery Test ${id}`,
      slug: `ws-${id}`,
      adminEmail: `admin-${id}@example.test`,
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionStartsAt: '2026-01-01',
      subscriptionExpiresAt: '2027-12-31',
      maxSites: 10,
      annualPriceUsd: 500,
      ownerId: `uid-${id}`,
      createdAt: now,
      updatedAt: now,
    });
  }
  return extraIds;
}

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
  adminDb = getEmulatorAdminDb(ALLOWED_EMULATOR_PROJECT_ID);
  PREVIEW_READER = await createTestBackfillActor('PREVIEW_READER', 'actor-preview-reader', 'preview.reader@qhse-ops.example');
  MIGRATION_EXECUTOR = await createTestBackfillActor('MIGRATION_EXECUTOR', 'actor-migration-executor', 'migration.exec@qhse-ops.example');
  ROLLBACK_EXECUTOR = await createTestBackfillActor('ROLLBACK_EXECUTOR', 'actor-rollback-executor', 'rollback.exec@qhse-ops.example');
  AUDIT_READER = await createTestBackfillActor('AUDIT_READER', 'actor-audit-reader', 'audit.reader@qhse-ops.example');
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
});

describe('Stage 8 Remediation — RB-01, IAM-01, AUD-01, REC-01', () => {
  it('RB-01 [POSITIVE & NEGATIVE]: tests RESTORE_ORIGINAL, ALREADY_RESTORED, NOT_APPLIED, and CONFLICT (newer renewal protected)', async () => {
    // Seed one org with invalid date (will not be applied)
    const now = Timestamp.now();
    await adminDb.collection('organizations').doc('org-not-applied').set({
      name: 'Invalid Expiry Org',
      slug: 'ws-invalid-exp',
      adminEmail: 'invalid@example.test',
      plan: 'trial',
      subscriptionStatus: 'trial',
      subscriptionStartsAt: '2026-01-01',
      subscriptionExpiresAt: 'BAD_DATE',
      maxSites: 5,
      ownerId: 'uid-invalid',
      createdAt: now,
      updatedAt: now,
    });

    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 10 });
    const runId = 'run-rb01-suite';
    const execResult = await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });
    expect(execResult.status).toBe('COMPLETED');

    // Simulate newer subscription renewal / voucher redemption on orgB AFTER backfill
    await adminDb.collection('organizations').doc(IDS.orgB).update({
      plan: 'enterprise',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2029-12-31',
      annualPriceUsd: 2400,
      lastVoucherCode: 'KEY-RENEWED-9999',
      updatedAt: Timestamp.now(),
    });

    // Execute Rollback across orgA, orgB, org-not-applied, and an unknown org
    const rb1 = await executeRollback(adminDb, ROLLBACK_EXECUTOR, runId, {
      targetOrgIds: [IDS.orgA, IDS.orgB, 'org-not-applied', 'org-never-existed'],
    });

    const byOrg = new Map(rb1.results.map((r) => [r.orgId, r.outcome]));
    expect(byOrg.get(IDS.orgA)).toBe('RESTORE_ORIGINAL');
    expect(byOrg.get(IDS.orgB)).toBe('CONFLICT');
    expect(byOrg.get('org-not-applied')).toBe('NOT_APPLIED');
    expect(byOrg.get('org-never-existed')).toBe('NOT_APPLIED');

    // Verify orgA restored exact pre-image (backfill fields deleted because absent originally)
    const orgAData = (await adminDb.collection('organizations').doc(IDS.orgA).get()).data()!;
    expect(orgAData.subscriptionExpiresAt).toBe('2027-12-31');
    expect('subscriptionExpiresAtTs' in orgAData).toBe(false);
    expect('subscriptionBackfillVersion' in orgAData).toBe(false);

    // Verify orgB newer renewal was PROTECTED from overwrite
    const orgBData = (await adminDb.collection('organizations').doc(IDS.orgB).get()).data()!;
    expect(orgBData.plan).toBe('enterprise');
    expect(orgBData.subscriptionExpiresAt).toBe('2029-12-31');
    expect(orgBData.lastVoucherCode).toBe('KEY-RENEWED-9999');

    // A subset rollback must not mark the whole run complete while other
    // execution items remain APPLIED; the renewal conflict remains protected.
    const partialRun = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(partialRun.status).toBe('ROLLBACK_PARTIAL');

    // Repeating a restored item is idempotent and does not overwrite its pre-image.
    const rb2 = await resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId, {
      targetOrgIds: [IDS.orgA],
    });
    expect(rb2.results[0].outcome).toBe('ALREADY_RESTORED');
    const stillPartial = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(stillPartial.status).toBe('ROLLBACK_PARTIAL');
  });

  it('IAM-01 [NEGATIVE]: enforces strict role separation (Preview vs Migration vs Rollback vs Audit) and blocks client SDK access', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 10 });
    const runId = 'run-iam01-test';

    // PREVIEW_READER cannot execute backfill, resume, rollback, or read audit logs
    await expect(
      executeBackfill(adminDb, PREVIEW_READER, snapshot, { runId })
    ).rejects.toThrow(BackfillAuthorizationError);
    await expect(resumeBackfill(adminDb, PREVIEW_READER, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );
    await expect(executeRollback(adminDb, PREVIEW_READER, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );
    await expect(readAuditLogs(adminDb, PREVIEW_READER, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );

    // AUDIT_READER cannot preview, execute backfill, resume, or rollback
    await expect(createInventoryPreview(adminDb, AUDIT_READER)).rejects.toThrow(
      BackfillAuthorizationError
    );
    await expect(
      executeBackfill(adminDb, AUDIT_READER, snapshot, { runId })
    ).rejects.toThrow(BackfillAuthorizationError);
    await expect(executeRollback(adminDb, AUDIT_READER, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );

    // Execute legitimate run as MIGRATION_EXECUTOR
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });

    // MIGRATION_EXECUTOR cannot run rollback or read audit logs
    await expect(executeRollback(adminDb, MIGRATION_EXECUTOR, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );
    await expect(readAuditLogs(adminDb, MIGRATION_EXECUTOR, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );

    // ROLLBACK_EXECUTOR cannot run preview, execute backfill, resume, or read audit logs
    await expect(createInventoryPreview(adminDb, ROLLBACK_EXECUTOR)).rejects.toThrow(
      BackfillAuthorizationError
    );
    await expect(
      executeBackfill(adminDb, ROLLBACK_EXECUTOR, snapshot, { runId: 'run-rb-forbidden' })
    ).rejects.toThrow(BackfillAuthorizationError);
    await expect(readAuditLogs(adminDb, ROLLBACK_EXECUTOR, runId)).rejects.toThrow(
      BackfillAuthorizationError
    );

    // Caller-created or cloned role objects are rejected even when their fields look valid.
    await expect(
      createInventoryPreview(adminDb, { actorId: PREVIEW_READER.actorId, role: 'PREVIEW_READER' })
    ).rejects.toThrow(BackfillAuthorizationError);
    await expect(
      createInventoryPreview(adminDb, { actorId: '', role: 'PREVIEW_READER' })
    ).rejects.toThrow(BackfillAuthorizationError);

    // Firestore client SDK access (even Platform Owner and Org Admin) is strictly denied
    const ownerClient = authedDb(testEnv, IDENTITIES.platformOwner);
    const adminClient = authedDb(testEnv, IDENTITIES.orgAAdmin);

    await assertFails(getDoc(doc(ownerClient, 'backfillRuns', runId)));
    await assertFails(getDocs(collection(ownerClient, 'backfillAuditLogs')));
    await assertFails(getDoc(doc(adminClient, 'backfillRuns', runId, 'items', IDS.orgA)));
    await assertFails(
      setDoc(doc(ownerClient, 'backfillAuditLogs', 'forged-event'), {
        eventId: 'forged-event',
      })
    );
  });

  it('AUD-01 [SERIALIZATION]: omits undefined values recursively from durable audit details', async () => {
    const runId = 'run-audit-undefined-details';
    await appendSystemAuditEvent(adminDb, {
      runId,
      eventType: 'INVENTORY_PREVIEW_GENERATED',
      actorId: PREVIEW_READER.actorId,
      actorRole: PREVIEW_READER.role,
      manifestHash: 'manifest-test-hash',
      outcome: 'SERIALIZATION_TEST',
      details: {
        omitted: undefined,
        nested: {
          retained: 'value',
          omitted: undefined,
        },
      },
    });

    const [event] = await readAuditLogs(adminDb, AUDIT_READER, runId);
    expect(event.details).toEqual({ nested: { retained: 'value' } });
  });

  it('AUD-01 [POSITIVE & NEGATIVE]: records durable audit log with metadata and blocks modification/deletion by executors', async () => {
    const runId = 'run-aud01-test';
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, {
      pageSize: 10,
      auditRunId: runId,
    });
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });

    const events = await readAuditLogs(adminDb, AUDIT_READER, runId);
    expect(events.length).toBeGreaterThanOrEqual(5);

    const previewEvt = events.find((e) => e.eventType === 'INVENTORY_PREVIEW_GENERATED');
    const lockEvt = events.find((e) => e.eventType === 'MANIFEST_LOCKED');
    const orgAppliedEvt = events.find(
      (e) => e.eventType === 'ORG_APPLIED' && e.orgId === IDS.orgA
    );
    const completedEvt = events.find((e) => e.eventType === 'RUN_COMPLETED');

    expect(previewEvt?.actorId).toBe(PREVIEW_READER.actorId);
    expect(lockEvt?.actorId).toBe(MIGRATION_EXECUTOR.actorId);
    expect(orgAppliedEvt?.manifestHash).toBe(snapshot.manifestHash);
    expect(orgAppliedEvt?.timestampIso).toBeTruthy();
    expect(completedEvt?.outcome).toBe('COMPLETED');

    // Executors & readers are strictly blocked from modifying or deleting audit entries
    const targetEventId = orgAppliedEvt!.eventId;
    await expect(
      attemptModifyAuditLog(adminDb, MIGRATION_EXECUTOR, targetEventId, { outcome: 'FAKE' })
    ).rejects.toThrow(BackfillAuditImmutableError);

    await expect(
      attemptDeleteAuditLog(adminDb, MIGRATION_EXECUTOR, targetEventId)
    ).rejects.toThrow(BackfillAuditImmutableError);

    await expect(
      attemptDeleteAuditLog(adminDb, ROLLBACK_EXECUTOR, targetEventId)
    ).rejects.toThrow(BackfillAuditImmutableError);

    // Original audit document remains completely unmodified
    const afterTamperEvents = await readAuditLogs(adminDb, AUDIT_READER, runId);
    const intactEvt = afterTamperEvents.find((e) => e.eventId === targetEventId);
    expect(intactEvt?.outcome).toBe('APPLIED');

    // Tamper attempts are themselves durably recorded
    const securityEvents = await readAuditLogs(adminDb, AUDIT_READER, 'audit-security-events');
    expect(securityEvents.filter((e) => e.eventType === 'AUDIT_TAMPER_ATTEMPT').length).toBe(3);

    // Client SDK also cannot update/delete audit log entries
    const ownerClient = authedDb(testEnv, IDENTITIES.platformOwner);
    await assertFails(
      updateDoc(doc(ownerClient, 'backfillAuditLogs', targetEventId), { outcome: 'FAKE' })
    );
    await assertFails(deleteDoc(doc(ownerClient, 'backfillAuditLogs', targetEventId)));
  });

  it('REC-01 [POSITIVE & NEGATIVE]: stops automatically on failure/conflict and resumes remaining batches without re-executing completed orgs', async () => {
    const recIds = await seedFiveEligibleOrgs();
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 10 });

    const runId = 'run-rec01-recovery';
    const failTarget = recIds[2]; // 'org-rec-03'

    // Phase 1: Batch size = 2; inject transient failure on org-rec-03
    const firstAttempt = await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, {
      runId,
      stopPolicy: { batchSize: 2, maxFailures: 0, maxConflicts: 0 },
      hooks: {
        onSimulateOrgFailure: async (orgId) => {
          if (orgId === failTarget) {
            throw new Error('TRANSIENT_RPC_TIMEOUT');
          }
        },
      },
    });

    expect(firstAttempt.status).toBe('STOPPED');
    expect(firstAttempt.stopReason).toBe('FAILURE_THRESHOLD_EXCEEDED');
    expect(firstAttempt.stoppedAtOrgId).toBe(failTarget);

    // org-rec-01 & org-rec-02 succeeded; org-rec-04 & org-rec-05 untouched!
    expect(firstAttempt.appliedOrgIds).toContain(recIds[0]);
    expect(firstAttempt.appliedOrgIds).toContain(recIds[1]);
    expect(firstAttempt.untouchedOrgIds).toContain(recIds[3]);
    expect(firstAttempt.untouchedOrgIds).toContain(recIds[4]);

    const item1Before = (
      await adminDb.collection('backfillRuns').doc(runId).collection('items').doc(recIds[0]).get()
    ).data()!;
    expect(item1Before.status).toBe('APPLIED');

    // Phase 2: Resume run cleanly
    const resumed = await resumeBackfill(adminDb, MIGRATION_EXECUTOR, runId, {
      stopPolicy: { batchSize: 2, maxFailures: 0, maxConflicts: 0 },
    });

    expect(resumed.status).toBe('COMPLETED');
    // Previously applied orgs MUST be skipped and NOT re-executed
    expect(resumed.skippedIdempotentOrgIds).toContain(recIds[0]);
    expect(resumed.skippedIdempotentOrgIds).toContain(recIds[1]);
    expect(resumed.appliedOrgIds).toEqual(
      expect.arrayContaining([recIds[2], recIds[3], recIds[4]])
    );

    // Verify appliedAtIso of org-rec-01 was NOT overwritten during resume
    const item1After = (
      await adminDb.collection('backfillRuns').doc(runId).collection('items').doc(recIds[0]).get()
    ).data()!;
    expect(item1After.appliedAtIso).toBe(item1Before.appliedAtIso);

    // Verify stateHistory & audit trail clearly document STOPPED -> RUNNING -> COMPLETED
    const runDoc = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(runDoc.stateHistory.map((h: { toStatus: string }) => h.toStatus)).toEqual([
      'RUNNING',
      'STOPPED',
      'RUNNING',
      'COMPLETED',
    ]);

    const auditEvents = await readAuditLogs(adminDb, AUDIT_READER, runId);
    expect(auditEvents.some((e) => e.eventType === 'RUN_STOPPED')).toBe(true);
    expect(auditEvents.some((e) => e.eventType === 'RUN_RESUMED')).toBe(true);
    expect(auditEvents.some((e) => e.eventType === 'RUN_COMPLETED')).toBe(true);

    // Audit count of ORG_APPLIED for org-rec-01 must be strictly 1 (never re-executed)
    const org1AppliedEvents = auditEvents.filter(
      (e) => e.eventType === 'ORG_APPLIED' && e.orgId === recIds[0]
    );
    expect(org1AppliedEvents).toHaveLength(1);
  });

  it('RB-02 [STOPPED → ROLLBACK → RESUME]: rollback closes the forward-execution state and blocks resume', async () => {
    const recIds = await seedFiveEligibleOrgs();
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 20 });
    const runId = 'run-rollback-resume-lock';
    const stopped = await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, {
      runId,
      stopPolicy: { batchSize: 2, maxFailures: 0, maxConflicts: 0 },
      hooks: {
        onSimulateOrgFailure: async (orgId) => {
          if (orgId === recIds[2]) throw new Error('INJECTED_STOP_BEFORE_ROLLBACK');
        },
      },
    });
    expect(stopped.status).toBe('STOPPED');

    const rollbackResult = await executeRollback(adminDb, ROLLBACK_EXECUTOR, runId);
    expect(rollbackResult.restoredCount).toBeGreaterThan(0);

    const runAfterRollback = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(runAfterRollback.status).toBe('ROLLBACK_COMPLETED');
    expect(runAfterRollback.stateHistory.map((entry: { toStatus: string }) => entry.toStatus)).toContain('ROLLING_BACK');
    expect(runAfterRollback.stateHistory.map((entry: { toStatus: string }) => entry.toStatus)).toContain('ROLLBACK_COMPLETED');

    await expect(
      resumeBackfill(adminDb, MIGRATION_EXECUTOR, runId)
    ).rejects.toThrow(BackfillRunStateError);

    for (const id of rollbackResult.results.filter((item) => item.outcome === 'RESTORE_ORIGINAL').map((item) => item.orgId)) {
      const org = (await adminDb.collection('organizations').doc(id).get()).data()!;
      expect(org.subscriptionBackfillVersion).toBeUndefined();
      expect(org.subscriptionStartsAtTs).toBeUndefined();
      expect(org.subscriptionExpiresAtTs).toBeUndefined();
    }
  });


  it('RB-04 [PARTIAL ROLLBACK RESUME]: resumes remaining applied items and completes only when none remain', async () => {
    const recIds = await seedFiveEligibleOrgs();
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 20 });
    const runId = 'run-rollback-partial-resume';
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });

    const first = await executeRollback(adminDb, ROLLBACK_EXECUTOR, runId, {
      targetOrgIds: [recIds[0]],
    });
    expect(first.restoredCount).toBe(1);

    const partial = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(partial.status).toBe('ROLLBACK_PARTIAL');

    // Forward execution remains permanently closed once rollback has started.
    await expect(resumeBackfill(adminDb, MIGRATION_EXECUTOR, runId)).rejects.toThrow(
      BackfillRunStateError
    );

    const resumed = await resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId);
    expect(resumed.restoredCount).toBeGreaterThan(0);

    const completed = (await adminDb.collection('backfillRuns').doc(runId).get()).data()!;
    expect(completed.status).toBe('ROLLBACK_COMPLETED');
    const remaining = await adminDb.collection('backfillRuns').doc(runId).collection('items').get();
    expect(remaining.docs.filter((d) => d.data().status === 'APPLIED')).toHaveLength(0);

    // A further recovery call is idempotent; already-restored items are not rewritten.
    const firstItemBefore = (await adminDb.collection('backfillRuns').doc(runId)
      .collection('items').doc(recIds[0]).get()).data()!;
    const repeated = await resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId);
    expect(repeated.alreadyRestoredCount).toBeGreaterThan(0);
    const firstItemAfter = (await adminDb.collection('backfillRuns').doc(runId)
      .collection('items').doc(recIds[0]).get()).data()!;
    expect(firstItemAfter.rolledBackAtIso).toBe(firstItemBefore.rolledBackAtIso);
  });

  it('RB-05 [CONCURRENT ROLLBACK FINALIZATION]: commits one terminal state and one terminal audit event', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 20 });
    const runId = 'run-rollback-concurrent-finalizers';
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });

    const runRef = adminDb.collection('backfillRuns').doc(runId);
    const before = (await runRef.get()).data()!;
    await runRef.update({
      status: 'ROLLING_BACK',
      stateHistory: [
        ...before.stateHistory,
        {
          fromStatus: 'COMPLETED',
          toStatus: 'ROLLING_BACK',
          reason: 'SIMULATED_INTERRUPTION_BEFORE_RECOVERY',
          actorId: ROLLBACK_EXECUTOR.actorId,
          actorRole: ROLLBACK_EXECUTOR.role,
          timestampIso: new Date().toISOString(),
        },
      ],
    });

    // Hold both recovery calls immediately before their final transactions so
    // their finalizers contend deterministically on the same run and item set.
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const beforeFinalize = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await barrier;
    };

    const [first, second] = await Promise.all([
      resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId, { hooks: { beforeFinalize } }),
      resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId, { hooks: { beforeFinalize } }),
    ]);

    expect(first.restoredCount + second.restoredCount).toBeGreaterThan(0);
    const finalRun = (await runRef.get()).data()!;
    expect(finalRun.status).toBe('ROLLBACK_COMPLETED');
    expect(finalRun.stateHistory.filter(
      (entry: { toStatus: string }) => entry.toStatus === 'ROLLBACK_COMPLETED'
    )).toHaveLength(1);

    const remaining = await runRef.collection('items').get();
    expect(remaining.docs.filter((item) => item.data().status === 'APPLIED')).toHaveLength(0);

    const auditEvents = await readAuditLogs(adminDb, AUDIT_READER, runId);
    expect(auditEvents.filter((event) => event.eventType === 'ROLLBACK_COMPLETED')).toHaveLength(1);
  });

  it('RB-06 [BACKFILL/ROLLBACK RACE]: only the operation holding the run-state transition may proceed', async () => {
    // Each race direction owns an isolated organization set and a preview created
    // only after that set is seeded. This prevents Case A's completed Backfill
    // from consuming Case B's inventory before its rollback can restore anything.
    const recIdsA = await seedFiveEligibleOrgs('org-race-a');
    const snapshotA = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 20 });
    const recIdsB = await seedFiveEligibleOrgs('org-race-b');
    const snapshotB = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 20 });

    const createStoppedRun = async (runId: string, snapshot: Awaited<ReturnType<typeof createInventoryPreview>>, recIds: string[]) => {
      const stopped = await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, {
        runId,
        stopPolicy: { batchSize: 2, maxFailures: 0, maxConflicts: 0 },
        hooks: {
          onSimulateOrgFailure: async (orgId) => {
            if (orgId === recIds[2]) throw new Error('RACE_TEST_STOP');
          },
        },
      });
      expect(stopped.status).toBe('STOPPED');
    };

    // Case A: resumeBackfill wins the RUNNING transition. Rollback must be denied
    // while the resumed forward operation is held at its first batch boundary.
    const resumeWinsRunId = 'run-race-resume-wins';
    await createStoppedRun(resumeWinsRunId, snapshotA, recIdsA);
    let resumeEntered!: () => void;
    let releaseResume!: () => void;
    const resumeStarted = new Promise<void>((resolve) => { resumeEntered = resolve; });
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });

    const forwardPromise = resumeBackfill(adminDb, MIGRATION_EXECUTOR, resumeWinsRunId, {
      hooks: {
        beforeBatchStart: async () => {
          resumeEntered();
          await resumeGate;
        },
      },
    });
    await resumeStarted;
    await expect(
      executeRollback(adminDb, ROLLBACK_EXECUTOR, resumeWinsRunId)
    ).rejects.toThrow(/A running Backfill must stop before rollback can begin/);
    releaseResume();
    const forwardResult = await forwardPromise;
    expect(forwardResult.status).toBe('COMPLETED');

    // Case B: rollback wins the ROLLING_BACK transition. Forward resume must be
    // denied while rollback is held before its atomic finalization transaction.
    const rollbackWinsRunId = 'run-race-rollback-wins';
    await createStoppedRun(rollbackWinsRunId, snapshotB, recIdsB);
    const rollbackItemsRef = adminDb.collection('backfillRuns').doc(rollbackWinsRunId).collection('items');
    const appliedBeforeRollback = await rollbackItemsRef.where('status', '==', 'APPLIED').get();
    expect(appliedBeforeRollback.size).toBeGreaterThan(0);
    expect(appliedBeforeRollback.docs.some((item) => recIdsB.includes(item.id))).toBe(true);

    let rollbackEntered!: () => void;
    let releaseRollback!: () => void;
    const rollbackStarted = new Promise<void>((resolve) => { rollbackEntered = resolve; });
    const rollbackGate = new Promise<void>((resolve) => { releaseRollback = resolve; });

    const rollbackPromise = executeRollback(adminDb, ROLLBACK_EXECUTOR, rollbackWinsRunId, {
      hooks: {
        beforeFinalize: async () => {
          rollbackEntered();
          await rollbackGate;
        },
      },
    });
    await rollbackStarted;
    await expect(
      resumeBackfill(adminDb, MIGRATION_EXECUTOR, rollbackWinsRunId)
    ).rejects.toThrow(BackfillRunStateError);
    releaseRollback();
    const rollbackResult = await rollbackPromise;
    expect(rollbackResult.restoredCount).toBeGreaterThan(0);

    const rollbackWinsRef = adminDb.collection('backfillRuns').doc(rollbackWinsRunId);
    const remainingApplied = await rollbackItemsRef.where('status', '==', 'APPLIED').get();
    expect(remainingApplied).toHaveLength(0);

    const resumeWinsState = (await adminDb.collection('backfillRuns').doc(resumeWinsRunId).get()).data()!;
    const rollbackWinsState = (await rollbackWinsRef.get()).data()!;
    expect(resumeWinsState.status).toBe('COMPLETED');
    expect(rollbackWinsState.status).toBe('ROLLBACK_COMPLETED');
    expect(rollbackWinsState.stateHistory.filter(
      (entry: { toStatus: string }) => entry.toStatus === 'ROLLBACK_COMPLETED'
    )).toHaveLength(1);

    const rollbackAudit = await readAuditLogs(adminDb, AUDIT_READER, rollbackWinsRunId);
    expect(rollbackAudit.filter((event) => event.eventType === 'ROLLBACK_COMPLETED')).toHaveLength(1);
  });

  it('RB-03 [INTERRUPTED ROLLBACK]: resumes only through the explicit recovery operation', async () => {
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 10 });
    const runId = 'run-interrupted-rollback-recovery';
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, { runId });

    const runRef = adminDb.collection('backfillRuns').doc(runId);
    const before = (await runRef.get()).data()!;
    await runRef.update({
      status: 'ROLLING_BACK',
      stateHistory: [
        ...before.stateHistory,
        {
          fromStatus: 'COMPLETED',
          toStatus: 'ROLLING_BACK',
          reason: 'SIMULATED_PROCESS_INTERRUPTION',
          actorId: ROLLBACK_EXECUTOR.actorId,
          actorRole: ROLLBACK_EXECUTOR.role,
          timestampIso: new Date().toISOString(),
        },
      ],
    });

    await expect(
      executeRollback(adminDb, ROLLBACK_EXECUTOR, runId)
    ).rejects.toThrow(/resumeRollback/);

    const recovered = await resumeRollback(adminDb, ROLLBACK_EXECUTOR, runId);
    expect(recovered.restoredCount).toBeGreaterThan(0);
    const after = (await runRef.get()).data()!;
    expect(after.status).toBe('ROLLBACK_COMPLETED');
    expect(after.stateHistory.some((entry: { toStatus: string }) => entry.toStatus === 'ROLLBACK_COMPLETED')).toBe(true);
  });

});
