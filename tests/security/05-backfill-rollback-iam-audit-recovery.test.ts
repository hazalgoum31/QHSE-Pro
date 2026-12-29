import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, getDocs, collection, setDoc, updateDoc } from 'firebase/firestore';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMULATOR_PROJECT_ID,
  appendAuditEventInTx,
  appendSystemAuditEvent,
  attemptDeleteAuditLog,
  attemptModifyAuditLog,
  BACKFILL_AUDIT_COLLECTION,
  BackfillAuditImmutableError,
  BackfillAuthorizationError,
  createInventoryPreview,
  executeBackfill,
  executeRollback,
  getEmulatorAdminDb,
  readAuditLogs,
  resumeBackfill,
  type BackfillActor,
} from '../../server/backfill';
import {
  assertFails,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
} from './emulatorHelpers';

const PREVIEW_READER: BackfillActor = {
  actorId: 'actor-preview-reader',
  role: 'PREVIEW_READER',
};

const MIGRATION_EXECUTOR: BackfillActor = {
  actorId: 'actor-migration-executor',
  role: 'MIGRATION_EXECUTOR',
};

const ROLLBACK_EXECUTOR: BackfillActor = {
  actorId: 'actor-rollback-executor',
  role: 'ROLLBACK_EXECUTOR',
};

const AUDIT_READER: BackfillActor = {
  actorId: 'actor-audit-reader',
  role: 'AUDIT_READER',
};

let testEnv: RulesTestEnvironment;
let adminDb: AdminFirestore;

async function seedFiveEligibleOrgs(): Promise<string[]> {
  const now = Timestamp.now();
  const extraIds = ['org-rec-01', 'org-rec-02', 'org-rec-03', 'org-rec-04', 'org-rec-05'];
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

    // Second rollback on orgA must return ALREADY_RESTORED idempotently
    const rb2 = await executeRollback(adminDb, ROLLBACK_EXECUTOR, runId, {
      targetOrgIds: [IDS.orgA],
    });
    expect(rb2.results[0].outcome).toBe('ALREADY_RESTORED');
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

    // Invalid / missing actor identity is rejected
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

  it('AUD-01 [PHASE B — SANITIZATION & IMMUTABILITY]: strips optional/nested undefined details cleanly on completion, stop, and tx.create()', async () => {
    const runId = 'run-aud-phase-b';
    const eventId = await appendSystemAuditEvent(adminDb, {
      runId,
      eventType: 'INVENTORY_PREVIEW_GENERATED',
      actorId: PREVIEW_READER.actorId,
      actorRole: PREVIEW_READER.role,
      manifestHash: 'sha256-phase-b',
      orgId: undefined,
      targetOrgIds: [IDS.orgA],
      outcome: 'CONSISTENT',
      details: {
        stopReason: undefined,
        explicitNull: null,
        nested: {
          keep: 'value',
          drop: undefined,
          explicitNull: null,
          deeper: { ok: 42, omitted: undefined },
        },
        items: ['first', { label: 'second', missing: undefined }],
      },
    });

    // Verify tx.create() preserves strict non-overwrite even on same ID in transaction
    await expect(
      adminDb.runTransaction(async (tx) => {
        const ref = adminDb.collection(BACKFILL_AUDIT_COLLECTION).doc(eventId);
        tx.create(ref, { tampered: true });
      })
    ).rejects.toThrow();

    // Verify appendAuditEventInTx works atomically with nested undefined fields
    const txEventId = await adminDb.runTransaction(async (tx) => {
      return appendAuditEventInTx(adminDb, tx, {
        runId,
        eventType: 'RUN_COMPLETED',
        actorId: MIGRATION_EXECUTOR.actorId,
        actorRole: MIGRATION_EXECUTOR.role,
        manifestHash: 'sha256-phase-b',
        outcome: 'COMPLETED',
        details: {
          stopReason: undefined,
          stoppedAtOrgId: undefined,
          appliedCount: 3,
        },
      });
    });

    const events = await readAuditLogs(adminDb, AUDIT_READER, runId);
    const sysEvt = events.find((e) => e.eventId === eventId);
    const txEvt = events.find((e) => e.eventId === txEventId);

    expect(sysEvt).toBeDefined();
    expect('orgId' in sysEvt!).toBe(false);
    expect(sysEvt?.details).toEqual({
      explicitNull: null,
      nested: { keep: 'value', explicitNull: null, deeper: { ok: 42 } },
      items: ['first', { label: 'second' }],
    });

    // Undefined array entries are rejected rather than silently shifting array indexes.
    const invalidArrayRunId = 'run-aud-phase-b-invalid-array';
    await expect(
      appendSystemAuditEvent(adminDb, {
        runId: invalidArrayRunId,
        eventType: 'INVENTORY_PREVIEW_GENERATED',
        actorId: PREVIEW_READER.actorId,
        actorRole: PREVIEW_READER.role,
        manifestHash: 'sha256-invalid-array',
        outcome: 'REJECTED',
        details: { items: ['first', undefined, 'third'] },
      })
    ).rejects.toThrow(/undefined array item/i);

    const invalidArrayEvents = await adminDb
      .collection(BACKFILL_AUDIT_COLLECTION)
      .where('runId', '==', invalidArrayRunId)
      .get();
    expect(invalidArrayEvents.empty).toBe(true);

    expect(txEvt?.eventType).toBe('RUN_COMPLETED');
    expect(txEvt?.details).toEqual({ appliedCount: 3 });

    // Confirm real RUN_STOPPED log populates stopReason & stoppedAtOrgId while RUN_COMPLETED omits them cleanly
    const snapshot = await createInventoryPreview(adminDb, PREVIEW_READER, { pageSize: 10 });
    await executeBackfill(adminDb, MIGRATION_EXECUTOR, snapshot, {
      runId: 'run-aud-phase-b-stop',
      stopPolicy: { maxFailures: 0, batchSize: 10 },
      hooks: {
        onSimulateOrgFailure: async (orgId) => {
          if (orgId === IDS.orgA) throw new Error('FORCED_STOP_AUDIT_CHECK');
        },
      },
    });
    const stopLogs = await readAuditLogs(adminDb, AUDIT_READER, 'run-aud-phase-b-stop');
    const stoppedEvt = stopLogs.find((e) => e.eventType === 'RUN_STOPPED');
    expect(stoppedEvt?.details?.stopReason).toBe('FAILURE_THRESHOLD_EXCEEDED');
    expect(stoppedEvt?.details?.stoppedAtOrgId).toBe(IDS.orgA);
  });
});
