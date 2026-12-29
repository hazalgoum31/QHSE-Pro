import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { Timestamp, type Firestore as AdminFirestore } from 'firebase-admin/firestore';
import {
  ALLOWED_EMULATOR_PROJECT_ID,
  BackfillRunLockError,
  createRunLockOwnerId,
  createRunLockService,
  getEmulatorAdminDb,
  readAuditLogs,
  type BackfillActor,
  type RunLockMode,
} from '../../server/backfill';
import {
  createEmulatorEnv,
  createTestBackfillActor,
  seedBaselineFixtures,
} from './emulatorHelpers';

const RUN_ID = 'run-lock-service-isolated';
const MANIFEST_HASH = 'synthetic-manifest-hash-run-lock-tests';

let testEnv: RulesTestEnvironment;
let adminDb: AdminFirestore;
let migrationActorA: BackfillActor;
let migrationActorB: BackfillActor;
let rollbackActor: BackfillActor;
let previewActor: BackfillActor;
let auditActor: BackfillActor;
let currentTimeMs = Date.parse('2026-12-29T20:00:00.000Z');

const lockService = () => createRunLockService(adminDb, {
  projectId: ALLOWED_EMULATOR_PROJECT_ID,
  leaseDurationMs: 60_000,
  safetyMarginMs: 5_000,
  clock: () => currentTimeMs,
});

function request(
  ownerId: string,
  mode: RunLockMode = 'BACKFILL',
  runId = RUN_ID,
  fencingToken?: number
) {
  return {
    runId,
    ownerId,
    mode,
    ...(fencingToken === undefined ? {} : { fencingToken }),
  };
}

async function seedRun(runId = RUN_ID): Promise<void> {
  const now = Timestamp.fromMillis(currentTimeMs);
  await adminDb.collection('backfillRuns').doc(runId).set({
    runId,
    manifestHash: MANIFEST_HASH,
    snapshotId: 'synthetic-snapshot-run-lock-tests',
    status: 'STOPPED',
    actorId: migrationActorA.actorId,
    actorRole: migrationActorA.role,
    totalEligible: 0,
    appliedCount: 0,
    skippedIdempotentCount: 0,
    conflictCount: 0,
    failedCount: 0,
    processedOrgIds: [],
    stateHistory: [],
    createdAtIso: now.toDate().toISOString(),
    updatedAtIso: now.toDate().toISOString(),
  });
}

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
  adminDb = getEmulatorAdminDb(ALLOWED_EMULATOR_PROJECT_ID);
  migrationActorA = await createTestBackfillActor(
    'MIGRATION_EXECUTOR',
    'actor-lock-migration-a',
    'lock.migration.a@qhse-ops.example'
  );
  migrationActorB = await createTestBackfillActor(
    'MIGRATION_EXECUTOR',
    'actor-lock-migration-b',
    'lock.migration.b@qhse-ops.example'
  );
  rollbackActor = await createTestBackfillActor(
    'ROLLBACK_EXECUTOR',
    'actor-lock-rollback',
    'lock.rollback@qhse-ops.example'
  );
  previewActor = await createTestBackfillActor(
    'PREVIEW_READER',
    'actor-lock-preview',
    'lock.preview@qhse-ops.example'
  );
  auditActor = await createTestBackfillActor(
    'AUDIT_READER',
    'actor-lock-audit',
    'lock.audit@qhse-ops.example'
  );
});

beforeEach(async () => {
  currentTimeMs = Date.parse('2026-12-29T20:00:00.000Z');
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
  await seedRun();
});

afterAll(async () => {
  await testEnv?.cleanup();
});

describe('Central Backfill/Rollback run-lock service — Emulator only', () => {
  it('LK-01: acquires the first lock and atomically records its audit event', async () => {
    const ownerId = createRunLockOwnerId();
    const granted = await lockService().acquire(migrationActorA, request(ownerId));

    expect(granted.status).toBe('ACTIVE');
    expect(granted.ownerId).toBe(ownerId);
    expect(granted.fencingToken).toBe(1);
    expect(granted.mode).toBe('BACKFILL');

    const run = (await adminDb.collection('backfillRuns').doc(RUN_ID).get()).data()!;
    expect(run.fencingToken).toBe(1);
    expect(run.lock.ownerId).toBe(ownerId);

    const events = await readAuditLogs(adminDb, auditActor, RUN_ID);
    expect(events.filter((event) => event.eventType === 'RUN_LOCK_ACQUIRED')).toHaveLength(1);
  });

  it('LK-02: makes a same-owner acquisition retry idempotent without extending or duplicating audit', async () => {
    const ownerId = createRunLockOwnerId();
    const first = await lockService().acquire(migrationActorA, request(ownerId));
    currentTimeMs += 10_000;
    const retry = await lockService().acquire(migrationActorA, request(ownerId));

    expect(retry.fencingToken).toBe(first.fencingToken);
    expect(retry.leaseExpiresAt.toMillis()).toBe(first.leaseExpiresAt.toMillis());
    const events = await readAuditLogs(adminDb, auditActor, RUN_ID);
    expect(events.filter((event) => event.eventType === 'RUN_LOCK_ACQUIRED')).toHaveLength(1);
  });

  it('LK-03: denies a second owner while the first owner has a valid lease', async () => {
    await lockService().acquire(migrationActorA, request(createRunLockOwnerId()));
    await expect(
      lockService().acquire(migrationActorB, request(createRunLockOwnerId()))
    ).rejects.toMatchObject({ code: 'LOCK_HELD' });
  });

  it('LK-04: resolves simultaneous acquisitions to exactly one owner', async () => {
    const ownerA = createRunLockOwnerId();
    const ownerB = createRunLockOwnerId();
    const results = await Promise.allSettled([
      lockService().acquire(migrationActorA, request(ownerA)),
      lockService().acquire(migrationActorB, request(ownerB)),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const run = (await adminDb.collection('backfillRuns').doc(RUN_ID).get()).data()!;
    expect([ownerA, ownerB]).toContain(run.lock.ownerId);
    expect(run.fencingToken).toBe(1);

    const events = await readAuditLogs(adminDb, auditActor, RUN_ID);
    expect(events.filter((event) =>
      event.eventType === 'RUN_LOCK_ACQUIRED' || event.eventType === 'RUN_LOCK_TAKEN_OVER'
    )).toHaveLength(1);
  });

  it('LK-05: takes over an expired lease with a strictly higher fencing token', async () => {
    const ownerA = createRunLockOwnerId();
    const first = await lockService().acquire(migrationActorA, request(ownerA));
    currentTimeMs = first.leaseExpiresAt.toMillis() + 1;

    const ownerB = createRunLockOwnerId();
    const second = await lockService().acquire(migrationActorB, request(ownerB));

    expect(second.ownerId).toBe(ownerB);
    expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(second.status).toBe('ACTIVE');
    await expect(
      lockService().validate(migrationActorA, request(ownerA, 'BACKFILL', RUN_ID, first.fencingToken))
    ).rejects.toMatchObject({ code: 'LOCK_STALE_FENCE' });

    const events = await readAuditLogs(adminDb, auditActor, RUN_ID);
    expect(events.filter((event) => event.eventType === 'RUN_LOCK_TAKEN_OVER')).toHaveLength(1);
  });

  it('LK-06: renews only for the current owner, actor, mode and token', async () => {
    const ownerId = createRunLockOwnerId();
    const first = await lockService().acquire(migrationActorA, request(ownerId));
    currentTimeMs += 20_000;

    const renewed = await lockService().renew(
      migrationActorA,
      request(ownerId, 'BACKFILL', RUN_ID, first.fencingToken)
    );
    expect(renewed.fencingToken).toBe(first.fencingToken);
    expect(renewed.leaseExpiresAt.toMillis()).toBe(currentTimeMs + 60_000);

    await expect(
      lockService().renew(
        migrationActorB,
        request(ownerId, 'BACKFILL', RUN_ID, first.fencingToken)
      )
    ).rejects.toMatchObject({ code: 'LOCK_ACTOR_MISMATCH' });
  });

  it('LK-07: rejects a stale fencing token even when the owner id is known', async () => {
    const ownerId = createRunLockOwnerId();
    const granted = await lockService().acquire(migrationActorA, request(ownerId));
    await expect(
      lockService().validate(
        migrationActorA,
        request(ownerId, 'BACKFILL', RUN_ID, granted.fencingToken + 1)
      )
    ).rejects.toMatchObject({ code: 'LOCK_STALE_FENCE' });
  });

  it('LK-08: refuses to renew after the lease has expired', async () => {
    const ownerId = createRunLockOwnerId();
    const granted = await lockService().acquire(migrationActorA, request(ownerId));
    currentTimeMs = granted.leaseExpiresAt.toMillis() + 1;

    await expect(
      lockService().renew(
        migrationActorA,
        request(ownerId, 'BACKFILL', RUN_ID, granted.fencingToken)
      )
    ).rejects.toMatchObject({ code: 'LOCK_LEASE_EXPIRED' });
  });

  it('LK-09: releases only the current lease and preserves the fencing counter for reacquisition', async () => {
    const firstOwner = createRunLockOwnerId();
    const first = await lockService().acquire(migrationActorA, request(firstOwner));
    const released = await lockService().release(
      migrationActorA,
      request(firstOwner, 'BACKFILL', RUN_ID, first.fencingToken)
    );
    expect(released.status).toBe('RELEASED');

    const second = await lockService().acquire(migrationActorB, request(createRunLockOwnerId()));
    expect(second.fencingToken).toBe(first.fencingToken + 1);

    const run = (await adminDb.collection('backfillRuns').doc(RUN_ID).get()).data()!;
    expect(run.fencingToken).toBe(second.fencingToken);
  });

  it('LK-10: rejects release by a different verified operator', async () => {
    const ownerId = createRunLockOwnerId();
    const granted = await lockService().acquire(migrationActorA, request(ownerId));

    await expect(
      lockService().release(
        migrationActorB,
        request(ownerId, 'BACKFILL', RUN_ID, granted.fencingToken)
      )
    ).rejects.toMatchObject({ code: 'LOCK_ACTOR_MISMATCH' });
  });

  it('LK-11: an expired-lease renew/acquire race cannot renew the stale owner', async () => {
    const ownerA = createRunLockOwnerId();
    const first = await lockService().acquire(migrationActorA, request(ownerA));
    currentTimeMs = first.leaseExpiresAt.toMillis() + 1;

    const ownerB = createRunLockOwnerId();
    const results = await Promise.allSettled([
      lockService().renew(
        migrationActorA,
        request(ownerA, 'BACKFILL', RUN_ID, first.fencingToken)
      ),
      lockService().acquire(migrationActorB, request(ownerB)),
    ]);

    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('fulfilled');
    const run = (await adminDb.collection('backfillRuns').doc(RUN_ID).get()).data()!;
    expect(run.lock.ownerId).toBe(ownerB);
    expect(run.fencingToken).toBe(first.fencingToken + 1);
  });

  it('LK-12: denies a mode change while another mode owns a valid lease', async () => {
    const ownerId = createRunLockOwnerId();
    await lockService().acquire(migrationActorA, request(ownerId, 'BACKFILL'));
    await expect(
      lockService().acquire(rollbackActor, request(createRunLockOwnerId(), 'ROLLBACK'))
    ).rejects.toMatchObject({ code: 'LOCK_HELD' });
  });

  it('LK-13: enforces role capability checks before any lock write', async () => {
    await expect(
      lockService().acquire(previewActor, request(createRunLockOwnerId()))
    ).rejects.toThrow(/not authorized|UNTRUSTED_ACTOR/i);

    const run = (await adminDb.collection('backfillRuns').doc(RUN_ID).get()).data()!;
    expect(run.lock).toBeUndefined();
    expect(run.fencingToken).toBeUndefined();
  });

  it('LK-14: fails closed when the stored fencing counter and lock record disagree', async () => {
    await adminDb.collection('backfillRuns').doc(RUN_ID).update({
      fencingToken: 9,
      lock: {
        ownerId: createRunLockOwnerId(),
        actorId: migrationActorA.actorId,
        mode: 'BACKFILL',
        status: 'ACTIVE',
        fencingToken: 8,
        acquiredAt: Timestamp.fromMillis(currentTimeMs),
        heartbeatAt: Timestamp.fromMillis(currentTimeMs),
        leaseExpiresAt: Timestamp.fromMillis(currentTimeMs + 60_000),
      },
    });

    await expect(
      lockService().acquire(migrationActorB, request(createRunLockOwnerId()))
    ).rejects.toMatchObject({ code: 'LOCK_STATE_CORRUPT' });
  });
});
