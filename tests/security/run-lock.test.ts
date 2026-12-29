import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMULATOR_PROJECT_ID,
  BACKFILL_AUDIT_COLLECTION,
  getEmulatorAdminDb,
  readAuditLogs,
  type BackfillActor,
} from '../../server/backfill';
import * as runLockModule from '../../server/backfill/runLock';
import {
  acquireRunLockInTransaction,
  createBackfillRunInTransaction,
  LOCK_TIMING_DOCUMENTATION,
  releaseRunLockInTransaction,
  renewRunLockInTransaction,
  RunLockError,
  RUNS_COLLECTION,
  validateInTransaction,
  type LockMode,
  type ManagedRunStatus,
} from '../../server/backfill/runLock';
import { createEmulatorEnv, IDS, seedBaselineFixtures } from './emulatorHelpers';

const MIGRATOR: BackfillActor = {
  actorId: 'worker-migrator-01',
  role: 'MIGRATION_EXECUTOR',
};

const MIGRATOR_2: BackfillActor = {
  actorId: 'worker-migrator-02',
  role: 'MIGRATION_EXECUTOR',
};

const ROLLBACK_EXEC: BackfillActor = {
  actorId: 'worker-rollback-01',
  role: 'ROLLBACK_EXECUTOR',
};

const AUDIT_READER: BackfillActor = {
  actorId: 'security-audit-reader-01',
  role: 'AUDIT_READER',
};

const TIMING_POLICY = {
  leaseTtlMs: 20_000,
  clockSkewMs: 2_000,
  maxTxDurationMs: 3_000,
  safetyMarginMs: 5_000,
};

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

describe('Centralized RunLock Service — Stage 8 Remediation (LK-23 .. LK-32)', () => {
  it('LK-23: concurrent createBackfillRunInTransaction race allows exactly one winner, token=1, rejects duplicates & ROLLBACK creation', async () => {
    const t0 = 1_750_000_000_000;
    const runId = 'run-lk23-race';

    const [resA, resB] = await Promise.allSettled([
      createBackfillRunInTransaction(adminDb, {
        runId,
        manifestHash: 'sha256-lk23-manifest',
        snapshotId: 'snap-lk23',
        eligibleEntries: [],
        actor: MIGRATOR,
        ownerId: 'owner-create-a',
        nowMs: t0,
        timingPolicy: TIMING_POLICY,
      }),
      createBackfillRunInTransaction(adminDb, {
        runId,
        manifestHash: 'sha256-lk23-manifest',
        snapshotId: 'snap-lk23',
        eligibleEntries: [],
        actor: MIGRATOR_2,
        ownerId: 'owner-create-b',
        nowMs: t0,
        timingPolicy: TIMING_POLICY,
      }),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createBackfillRunInTransaction>>>).value;
    expect(winner.status).toBe('RUNNING');
    expect(winner.fencingToken).toBe(1);
    expect(winner.lock.fencingToken).toBe(1);

    // Rejects creating a new run in ROLLBACK mode
    await expect(
      createBackfillRunInTransaction(adminDb, {
        runId: 'run-lk23-rollback-invalid',
        manifestHash: 'sha256-lk23-manifest',
        snapshotId: 'snap-lk23',
        eligibleEntries: [],
        actor: MIGRATOR,
        ownerId: 'owner-create-rb',
        mode: 'ROLLBACK' as unknown as 'BACKFILL',
        nowMs: t0,
      })
    ).rejects.toMatchObject({ code: 'ROLLBACK_CREATION_FORBIDDEN' });

    const auditEvents = await readAuditLogs(adminDb, AUDIT_READER, runId);
    expect(auditEvents.filter((e) => e.eventType === 'RUN_STARTED')).toHaveLength(1);
    expect(auditEvents.filter((e) => (e.eventType as string) === 'RUN_LOCK_ACQUIRED')).toHaveLength(1);
  });

  it('LK-24: enforces explicit State x Mode acquisition matrix for BACKFILL and ROLLBACK', async () => {
    const t0 = 1_750_000_010_000;

    async function seedRunInState(
      runId: string,
      status: ManagedRunStatus,
      lockMode: LockMode = 'BACKFILL',
      lockStatus: 'ACTIVE' | 'RELEASED' = 'RELEASED',
      expiresAtMs: number = t0 + 20_000
    ): Promise<void> {
      await adminDb.collection(RUNS_COLLECTION).doc(runId).set({
        runId,
        manifestHash: 'sha256-lk24',
        snapshotId: 'snap-lk24',
        status,
        fencingToken: 2,
        lock: {
          status: lockStatus,
          mode: lockMode,
          ownerId: 'prev-owner-01',
          actorId: lockMode === 'BACKFILL' ? MIGRATOR.actorId : ROLLBACK_EXEC.actorId,
          actorRole: lockMode === 'BACKFILL' ? 'MIGRATION_EXECUTOR' : 'ROLLBACK_EXECUTOR',
          fencingToken: 2,
          acquiredAtMs: t0 - 10_000,
          renewedAtMs: t0 - 10_000,
          leaseExpiresAtMs: expiresAtMs,
          heartbeatCount: 0,
        },
        retiredOwnerIds: lockStatus === 'RELEASED' ? ['prev-owner-01'] : [],
        actorId: MIGRATOR.actorId,
        actorRole: 'MIGRATION_EXECUTOR',
        totalEligible: 0,
        appliedCount: 0,
        skippedIdempotentCount: 0,
        conflictCount: 0,
        failedCount: 0,
        processedOrgIds: [],
        eligibleEntries: [],
        stateHistory: [],
        createdAtIso: new Date(t0).toISOString(),
        updatedAtIso: new Date(t0).toISOString(),
      });
    }

    // BACKFILL allowed: STOPPED -> RUNNING, FAILED -> RUNNING, expired RUNNING takeover -> RUNNING
    for (const st of ['STOPPED', 'FAILED'] as const) {
      const id = `run-bf-allow-${st}`;
      await seedRunInState(id, st, 'BACKFILL', 'RELEASED');
      const acq = await acquireRunLockInTransaction(adminDb, {
        runId: id,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: `new-bf-${st}`,
        nowMs: t0,
        timingPolicy: TIMING_POLICY,
      });
      expect(acq.status).toBe('RUNNING');
      expect(acq.fencingToken).toBe(3);
    }

    await seedRunInState('run-bf-running-expired', 'RUNNING', 'BACKFILL', 'ACTIVE', t0 - 10_000);
    const takeoverBf = await acquireRunLockInTransaction(adminDb, {
      runId: 'run-bf-running-expired',
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'new-bf-takeover',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });
    expect(takeoverBf.status).toBe('RUNNING');
    expect(takeoverBf.outcome).toBe('TAKEN_OVER');
    expect(takeoverBf.fencingToken).toBe(3);

    // BACKFILL rejected: active RUNNING by other owner, COMPLETED, ROLLING_BACK, ROLLBACK_COMPLETED, ROLLED_BACK
    await seedRunInState('run-bf-running-active', 'RUNNING', 'BACKFILL', 'ACTIVE', t0 + 30_000);
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId: 'run-bf-running-active',
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'other-bf-owner',
        nowMs: t0,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'LOCK_HELD_BY_OTHER_OWNER' });

    for (const st of ['COMPLETED', 'ROLLING_BACK', 'ROLLBACK_COMPLETED', 'ROLLED_BACK'] as const) {
      const id = `run-bf-deny-${st}`;
      await seedRunInState(id, st, st.startsWith('ROLL') ? 'ROLLBACK' : 'BACKFILL', 'RELEASED');
      await expect(
        acquireRunLockInTransaction(adminDb, {
          runId: id,
          mode: 'BACKFILL',
          actor: MIGRATOR,
          ownerId: `deny-bf-${st}`,
          nowMs: t0,
        })
      ).rejects.toBeInstanceOf(RunLockError);
    }

    // ROLLBACK allowed: STOPPED, FAILED, COMPLETED, ROLLBACK_PARTIAL -> ROLLING_BACK
    for (const st of ['STOPPED', 'FAILED', 'COMPLETED', 'ROLLBACK_PARTIAL'] as const) {
      const id = `run-rb-allow-${st}`;
      await seedRunInState(id, st, 'BACKFILL', 'RELEASED');
      const acq = await acquireRunLockInTransaction(adminDb, {
        runId: id,
        mode: 'ROLLBACK',
        actor: ROLLBACK_EXEC,
        ownerId: `new-rb-${st}`,
        nowMs: t0,
        timingPolicy: TIMING_POLICY,
      });
      expect(acq.status).toBe('ROLLING_BACK');
      expect(acq.lock.mode).toBe('ROLLBACK');
      expect(acq.fencingToken).toBe(3);
    }

    // ROLLBACK resume from ROLLING_BACK allowed ONLY after previous ROLLBACK lease expires + safety margin
    await seedRunInState('run-rb-takeover', 'ROLLING_BACK', 'ROLLBACK', 'ACTIVE', t0 - 10_000);
    const rbTakeover = await acquireRunLockInTransaction(adminDb, {
      runId: 'run-rb-takeover',
      mode: 'ROLLBACK',
      actor: ROLLBACK_EXEC,
      ownerId: 'new-rb-takeover',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });
    expect(rbTakeover.status).toBe('ROLLING_BACK');
    expect(rbTakeover.outcome).toBe('TAKEN_OVER');

    // ROLLBACK rejected: RUNNING, PLANNED, ROLLBACK_COMPLETED, ROLLED_BACK
    for (const st of ['RUNNING', 'PLANNED', 'ROLLBACK_COMPLETED', 'ROLLED_BACK'] as const) {
      const id = `run-rb-deny-${st}`;
      await seedRunInState(id, st, 'BACKFILL', 'RELEASED');
      await expect(
        acquireRunLockInTransaction(adminDb, {
          runId: id,
          mode: 'ROLLBACK',
          actor: ROLLBACK_EXEC,
          ownerId: `deny-rb-${st}`,
          nowMs: t0,
        })
      ).rejects.toBeInstanceOf(RunLockError);
    }
  });

  it('LK-25: guarantees atomicity of state transition and lock acquisition (aborts both on mid-transaction fault)', async () => {
    const t0 = 1_750_000_020_000;
    const runId = 'run-lk25-atomic';

    const created = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk25',
      snapshotId: 'snap-lk25',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk25-01',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    await releaseRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk25-01',
      fencingToken: created.fencingToken,
      nextStatus: 'STOPPED',
      nowMs: t0 + 1_000,
    });

    // Inject fault inside acquire transaction -> neither status nor lock nor audit changes
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'ROLLBACK',
        actor: ROLLBACK_EXEC,
        ownerId: 'owner-lk25-rb-fail',
        nowMs: t0 + 2_000,
        beforeCommitHook: () => {
          throw new Error('SIMULATED_TX_ABORT_LK25');
        },
      })
    ).rejects.toThrow('SIMULATED_TX_ABORT_LK25');

    const snapAfterAbort = (await adminDb.collection(RUNS_COLLECTION).doc(runId).get()).data()!;
    expect(snapAfterAbort.status).toBe('STOPPED');
    expect(snapAfterAbort.fencingToken).toBe(1);
    expect(snapAfterAbort.lock.status).toBe('RELEASED');
    expect(snapAfterAbort.lock.ownerId).toBe('owner-lk25-01');
  });

  it('LK-26: enforces in-transaction validation only and rejects stale worker protected writes after takeover', async () => {
    // Verify standalone validate() is intentionally absent
    expect('validate' in runLockModule).toBe(false);
    expect(typeof validateInTransaction).toBe('function');

    const t0 = 1_750_000_030_000;
    const runId = 'run-lk26-fencing';

    const w1 = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk26',
      snapshotId: 'snap-lk26',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk26-w1',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });
    expect(w1.fencingToken).toBe(1);

    // Advance clock past lease + safetyMargin so Worker 2 legitimately takes over with token=2
    const tTakeover = w1.lock.leaseExpiresAtMs + TIMING_POLICY.safetyMarginMs;
    const w2 = await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk26-w2',
      nowMs: tTakeover,
      timingPolicy: TIMING_POLICY,
    });
    expect(w2.fencingToken).toBe(2);

    // Stale Worker 1 (owner-lk26-w1, token=1) attempts a protected write to organizations + items + audit
    // Even passing an early `nowMs`, validateInTransaction reads runRef inside tx and sees owner-lk26-w2 + token=2!
    await expect(
      adminDb.runTransaction(async (tx) => {
        await validateInTransaction(tx, adminDb, {
          runId,
          mode: 'BACKFILL',
          actor: MIGRATOR,
          ownerId: 'owner-lk26-w1',
          expectedFencingToken: 1,
          nowMs: t0 + 1_000,
          timingPolicy: TIMING_POLICY,
        });

        tx.update(adminDb.collection('organizations').doc(IDS.orgA), {
          subscriptionBackfillVersion: 99,
        });
        tx.set(adminDb.collection(RUNS_COLLECTION).doc(runId).collection('items').doc(IDS.orgA), {
          status: 'APPLIED',
          byStaleWorker: true,
        });
        tx.create(adminDb.collection(BACKFILL_AUDIT_COLLECTION).doc('stale-write-aud'), {
          runId,
          eventType: 'ORG_APPLIED',
        });
      })
    ).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });

    // Prove ZERO stale mutations landed on organizations, items, or audit log
    const orgASnap = await adminDb.collection('organizations').doc(IDS.orgA).get();
    expect(orgASnap.data()?.subscriptionBackfillVersion).toBeUndefined();

    const itemSnap = await adminDb
      .collection(RUNS_COLLECTION)
      .doc(runId)
      .collection('items')
      .doc(IDS.orgA)
      .get();
    expect(itemSnap.exists).toBe(false);

    const staleAuditSnap = await adminDb
      .collection(BACKFILL_AUDIT_COLLECTION)
      .doc('stale-write-aud')
      .get();
    expect(staleAuditSnap.exists).toBe(false);

    // Worker 2 with valid token=2 succeeds cleanly in the same atomic pattern
    await adminDb.runTransaction(async (tx) => {
      await validateInTransaction(tx, adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'owner-lk26-w2',
        expectedFencingToken: 2,
        nowMs: tTakeover + 1_000,
        timingPolicy: TIMING_POLICY,
      });
      tx.update(adminDb.collection('organizations').doc(IDS.orgA), {
        subscriptionBackfillVersion: 1,
        updatedAt: Timestamp.now(),
      });
    });

    const orgAAfterW2 = await adminDb.collection('organizations').doc(IDS.orgA).get();
    expect(orgAAfterW2.data()?.subscriptionBackfillVersion).toBe(1);
  });

  it('LK-27: rejects retry with missing or wrong fencingToken and accepts exact active match', async () => {
    const t0 = 1_750_000_040_000;
    const runId = 'run-lk27-retry';

    await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk27',
      snapshotId: 'snap-lk27',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk27-01',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    // Missing expectedFencingToken
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk27-01',
        nowMs: t0 + 1_000,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'FENCING_TOKEN_REQUIRED' });

    // Wrong expectedFencingToken
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk27-01',
        expectedFencingToken: 99,
        nowMs: t0 + 1_000,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'FENCING_TOKEN_MISMATCH' });

    // Valid idempotent retry
    const retry = await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk27-01',
      expectedFencingToken: 1,
      nowMs: t0 + 1_000,
      timingPolicy: TIMING_POLICY,
    });
    expect(retry.outcome).toBe('IDEMPOTENT_RETRY');
    expect(retry.fencingToken).toBe(1);
  });

  it('LK-28: rejects lock/counter inconsistencies and preserves monotonic fencingToken across release', async () => {
    const t0 = 1_750_000_050_000;

    // 1. Lock exists without durable fencingToken
    await adminDb.collection(RUNS_COLLECTION).doc('run-lk28-no-counter').set({
      runId: 'run-lk28-no-counter',
      manifestHash: 'sha256-lk28',
      snapshotId: 'snap-lk28',
      status: 'STOPPED',
      lock: {
        status: 'RELEASED',
        mode: 'BACKFILL',
        ownerId: 'owner-a',
        actorId: MIGRATOR.actorId,
        actorRole: 'MIGRATION_EXECUTOR',
        fencingToken: 1,
        acquiredAtMs: t0,
        renewedAtMs: t0,
        leaseExpiresAtMs: t0 + 20_000,
        heartbeatCount: 0,
      },
    });
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId: 'run-lk28-no-counter',
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-b',
        nowMs: t0,
      })
    ).rejects.toMatchObject({ code: 'LOCK_STATE_INCONSISTENT' });

    // 2. Durable fencingToken exists without consistent lock record
    await adminDb.collection(RUNS_COLLECTION).doc('run-lk28-no-lock').set({
      runId: 'run-lk28-no-lock',
      manifestHash: 'sha256-lk28',
      snapshotId: 'snap-lk28',
      status: 'STOPPED',
      fencingToken: 2,
    });
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId: 'run-lk28-no-lock',
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-b',
        nowMs: t0,
      })
    ).rejects.toMatchObject({ code: 'LOCK_STATE_INCONSISTENT' });

    // 3. Mismatched fencingToken between run and lock
    await adminDb.collection(RUNS_COLLECTION).doc('run-lk28-mismatch').set({
      runId: 'run-lk28-mismatch',
      manifestHash: 'sha256-lk28',
      snapshotId: 'snap-lk28',
      status: 'RUNNING',
      fencingToken: 5,
      lock: {
        status: 'ACTIVE',
        mode: 'BACKFILL',
        ownerId: 'owner-a',
        actorId: MIGRATOR.actorId,
        actorRole: 'MIGRATION_EXECUTOR',
        fencingToken: 4,
        acquiredAtMs: t0,
        renewedAtMs: t0,
        leaseExpiresAtMs: t0 + 20_000,
        heartbeatCount: 0,
      },
    });
    await expect(
      renewRunLockInTransaction(adminDb, {
        runId: 'run-lk28-mismatch',
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-a',
        fencingToken: 5,
        nowMs: t0 + 1_000,
      })
    ).rejects.toMatchObject({ code: 'LOCK_STATE_INCONSISTENT' });

    // 4. Release preserves non-zero token and next acquisition increments strictly (1 -> 2)
    await createBackfillRunInTransaction(adminDb, {
      runId: 'run-lk28-monotonic',
      manifestHash: 'sha256-lk28',
      snapshotId: 'snap-lk28',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-mono-1',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });
    const rel = await releaseRunLockInTransaction(adminDb, {
      runId: 'run-lk28-monotonic',
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-mono-1',
      fencingToken: 1,
      nextStatus: 'STOPPED',
      nowMs: t0 + 1_000,
    });
    expect(rel.fencingToken).toBe(1);
    expect(rel.lock.fencingToken).toBe(1);

    const acq2 = await acquireRunLockInTransaction(adminDb, {
      runId: 'run-lk28-monotonic',
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-mono-2',
      nowMs: t0 + 2_000,
      timingPolicy: TIMING_POLICY,
    });
    expect(acq2.fencingToken).toBe(2);
  });

  it('LK-29: tests exact Lease expiration boundaries, pre/post safety margins, non-owner renew, and final-state renew denial', async () => {
    expect(LOCK_TIMING_DOCUMENTATION.defaultSafetyMarginMs).toBe(
      LOCK_TIMING_DOCUMENTATION.defaultClockSkewMs + LOCK_TIMING_DOCUMENTATION.defaultMaxTxDurationMs
    );

    const t0 = 1_750_000_060_000;
    const runId = 'run-lk29-timing';

    const created = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk29',
      snapshotId: 'snap-lk29',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk29-01',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    const expiresAt = created.lock.leaseExpiresAtMs; // t0 + 20_000
    const margin = TIMING_POLICY.safetyMarginMs; // 5_000

    // Before pre-expiry safety margin: validateInTransaction succeeds
    await expect(
      adminDb.runTransaction((tx) =>
        validateInTransaction(tx, adminDb, {
          runId,
          mode: 'BACKFILL',
          actor: MIGRATOR,
          ownerId: 'owner-lk29-01',
          expectedFencingToken: 1,
          nowMs: expiresAt - margin - 1,
          timingPolicy: TIMING_POLICY,
        })
      )
    ).resolves.toBeDefined();

    // Inside pre-expiry safety margin [expiresAt - margin, expiresAt): rejected
    await expect(
      adminDb.runTransaction((tx) =>
        validateInTransaction(tx, adminDb, {
          runId,
          mode: 'BACKFILL',
          actor: MIGRATOR,
          ownerId: 'owner-lk29-01',
          expectedFencingToken: 1,
          nowMs: expiresAt - margin,
          timingPolicy: TIMING_POLICY,
        })
      )
    ).rejects.toMatchObject({ code: 'LEASE_IN_SAFETY_MARGIN' });

    await expect(
      renewRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk29-01',
        fencingToken: 1,
        nowMs: expiresAt - 1,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'LEASE_IN_SAFETY_MARGIN' });

    // Non-owner renew rejected even well before expiry
    await expect(
      renewRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'owner-lk29-other',
        fencingToken: 1,
        nowMs: t0 + 1_000,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });

    // At exact leaseExpiresAt: renew rejected as LEASE_EXPIRED
    await expect(
      renewRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk29-01',
        fencingToken: 1,
        nowMs: expiresAt,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });

    // Takeover inside post-expiry safety margin [expiresAt, expiresAt + margin): rejected
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'owner-lk29-02',
        nowMs: expiresAt + margin - 1,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'TAKEOVER_IN_SAFETY_MARGIN' });

    // At exact expiresAt + margin: takeover succeeds with fencingToken=2
    const takeover = await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk29-02',
      nowMs: expiresAt + margin,
      timingPolicy: TIMING_POLICY,
    });
    expect(takeover.fencingToken).toBe(2);

    // Finalize run -> renew after final state must be rejected
    await releaseRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk29-02',
      fencingToken: 2,
      nextStatus: 'COMPLETED',
      nowMs: expiresAt + margin + 1_000,
    });
    await expect(
      renewRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'owner-lk29-02',
        fencingToken: 2,
        nowMs: expiresAt + margin + 1_500,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'FINAL_RUN_STATE' });
  });

  it('LK-30: serializes concurrent renew, release, and takeover races and blocks old worker release/renew after takeover', async () => {
    const t0 = 1_750_000_070_000;
    const runId = 'run-lk30-race';

    const created = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk30',
      snapshotId: 'snap-lk30',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk30-w1',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    const tTakeover = created.lock.leaseExpiresAtMs + TIMING_POLICY.safetyMarginMs;

    // Concurrent race at takeover threshold: old worker tries renew + release while new worker tries takeover
    const [renewRes, releaseRes, takeoverRes] = await Promise.allSettled([
      renewRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk30-w1',
        fencingToken: 1,
        nowMs: tTakeover,
        timingPolicy: TIMING_POLICY,
      }),
      releaseRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk30-w1',
        fencingToken: 1,
        nextStatus: 'COMPLETED',
        nowMs: tTakeover,
      }),
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR_2,
        ownerId: 'owner-lk30-w2',
        nowMs: tTakeover,
        timingPolicy: TIMING_POLICY,
      }),
    ]);

    expect(renewRes.status).toBe('rejected');

    // Either release won first (leaving COMPLETED and blocking takeover) OR takeover won first (token=2 and blocking old release)
    const runAfter = (await adminDb.collection(RUNS_COLLECTION).doc(runId).get()).data()!;
    if (takeoverRes.status === 'fulfilled') {
      expect(releaseRes.status).toBe('rejected');
      expect(runAfter.fencingToken).toBe(2);
      expect(runAfter.lock.ownerId).toBe('owner-lk30-w2');

      // Explicit post-takeover release/renew by old worker MUST fail
      await expect(
        releaseRunLockInTransaction(adminDb, {
          runId,
          mode: 'BACKFILL',
          actor: MIGRATOR,
          ownerId: 'owner-lk30-w1',
          fencingToken: 1,
          nextStatus: 'COMPLETED',
          nowMs: tTakeover + 100,
        })
      ).rejects.toMatchObject({ code: 'OWNER_MISMATCH' });
    } else {
      expect(releaseRes.status).toBe('fulfilled');
      expect(runAfter.status).toBe('COMPLETED');
      expect(runAfter.lock.status).toBe('RELEASED');
    }
  });

  it('LK-31: records all lock lifecycle audit events via tx.create() without duplicating retry or final release events', async () => {
    const t0 = 1_750_000_080_000;
    const runId = 'run-lk31-audit';

    const created = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk31',
      snapshotId: 'snap-lk31',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk31-01',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    // Idempotent retry must NOT emit duplicate RUN_LOCK_ACQUIRED
    const retry = await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk31-01',
      expectedFencingToken: 1,
      nowMs: t0 + 1_000,
      timingPolicy: TIMING_POLICY,
    });
    expect(retry.outcome).toBe('IDEMPOTENT_RETRY');

    // Renew emits RUN_LOCK_RENEWED
    const renewed = await renewRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk31-01',
      fencingToken: 1,
      nowMs: t0 + 2_000,
      timingPolicy: TIMING_POLICY,
    });

    // Takeover after expiry + margin emits RUN_LOCK_TAKEN_OVER
    const tTakeover = renewed.leaseExpiresAtMs + TIMING_POLICY.safetyMarginMs;
    await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk31-02',
      nowMs: tTakeover,
      timingPolicy: TIMING_POLICY,
    });

    // Finalize twice -> RUN_LOCK_RELEASED and RUN_COMPLETED emitted ONLY ONCE
    const rel1 = await releaseRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk31-02',
      fencingToken: 2,
      nextStatus: 'COMPLETED',
      nowMs: tTakeover + 1_000,
    });
    expect(rel1.idempotentNoOp).toBe(false);

    const rel2 = await releaseRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR_2,
      ownerId: 'owner-lk31-02',
      fencingToken: 2,
      nextStatus: 'COMPLETED',
      nowMs: tTakeover + 1_500,
    });
    expect(rel2.idempotentNoOp).toBe(true);

    const events = await readAuditLogs(adminDb, AUDIT_READER, runId);
    const byType = (type: string) => events.filter((e) => e.eventType === type);

    expect(byType('RUN_STARTED')).toHaveLength(1);
    expect(byType('RUN_LOCK_ACQUIRED')).toHaveLength(1);
    expect(byType('RUN_LOCK_RENEWED')).toHaveLength(1);
    expect(byType('RUN_LOCK_TAKEN_OVER')).toHaveLength(1);
    expect(byType('RUN_LOCK_RELEASED')).toHaveLength(1);
    expect(byType('RUN_COMPLETED')).toHaveLength(1);
  });

  it('LK-32: forbids reusing ownerId after lease expiration or release', async () => {
    const t0 = 1_750_000_090_000;
    const runId = 'run-lk32-owner-reuse';

    const created = await createBackfillRunInTransaction(adminDb, {
      runId,
      manifestHash: 'sha256-lk32',
      snapshotId: 'snap-lk32',
      eligibleEntries: [],
      actor: MIGRATOR,
      ownerId: 'owner-lk32-reused',
      nowMs: t0,
      timingPolicy: TIMING_POLICY,
    });

    // After lease expiration + safety margin, reusing the same ownerId MUST fail
    const tAfterExpiry = created.lock.leaseExpiresAtMs + TIMING_POLICY.safetyMarginMs;
    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk32-reused',
        expectedFencingToken: 1,
        nowMs: tAfterExpiry,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'OWNER_ID_REUSE_FORBIDDEN' });

    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk32-reused',
        nowMs: tAfterExpiry,
        timingPolicy: TIMING_POLICY,
      })
    ).rejects.toMatchObject({ code: 'OWNER_ID_REUSE_FORBIDDEN' });

    // New ownerId takes over cleanly
    const takenOver = await acquireRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk32-fresh',
      nowMs: tAfterExpiry,
      timingPolicy: TIMING_POLICY,
    });
    expect(takenOver.fencingToken).toBe(2);

    // Release and transition to STOPPED, then verify neither previous ownerId can be reused
    await releaseRunLockInTransaction(adminDb, {
      runId,
      mode: 'BACKFILL',
      actor: MIGRATOR,
      ownerId: 'owner-lk32-fresh',
      fencingToken: 2,
      nextStatus: 'STOPPED',
      nowMs: tAfterExpiry + 500,
    });

    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk32-reused',
        nowMs: tAfterExpiry + 1_000,
      })
    ).rejects.toMatchObject({ code: 'OWNER_ID_REUSE_FORBIDDEN' });

    await expect(
      acquireRunLockInTransaction(adminDb, {
        runId,
        mode: 'BACKFILL',
        actor: MIGRATOR,
        ownerId: 'owner-lk32-fresh',
        nowMs: tAfterExpiry + 1_000,
      })
    ).rejects.toMatchObject({ code: 'OWNER_ID_REUSE_FORBIDDEN' });
  });
});
