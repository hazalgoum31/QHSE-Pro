import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { appendAuditEventInTx, appendSystemAuditEvent } from './auditLog';
import { assertEmulatorOnly } from './emulatorGuard';
import { assertAuthorized } from './iam';
import {
  assertAndLockConsistentManifest,
  buildPreImage,
  verifyManifestHash,
} from './inventory';
import {
  acquireRunLockInTransaction,
  createBackfillRunInTransaction,
  releaseRunLockInTransaction,
  RunLockError,
  validateInTransaction,
  type LockTimingPolicy,
} from './runLock';
import type {
  BackfillActor,
  BackfillExecutionItem,
  BackfillRunRecord,
  BackfillStopReason,
  ExecuteBackfillResult,
  ExecutionHooks,
  InventoryEntry,
  InventorySnapshot,
  StopPolicyConfig,
} from './types';

interface ActiveLockContext {
  ownerId: string;
  fencingToken: number;
  nowMs?: number;
  timingPolicy?: Partial<LockTimingPolicy>;
}

export const BACKFILL_RUNS_COLLECTION = 'backfillRuns';

export const DEFAULT_STOP_POLICY: StopPolicyConfig = {
  maxConflicts: 0,
  maxFailures: 0,
  stopOnUnexpectedChange: true,
  batchSize: 10,
};

export class BackfillRunStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackfillRunStateError';
  }
}

function preImagesEqual(
  a: ReturnType<typeof buildPreImage>,
  b: ReturnType<typeof buildPreImage>
): boolean {
  return (
    a.subscriptionStatus === b.subscriptionStatus &&
    a.subscriptionStartsAt === b.subscriptionStartsAt &&
    a.subscriptionExpiresAt === b.subscriptionExpiresAt &&
    a.plan === b.plan &&
    a.maxSites === b.maxSites &&
    a.annualPriceUsd === b.annualPriceUsd &&
    a.lastVoucherCode === b.lastVoucherCode &&
    a.subscriptionStartsAtTsMillis === b.subscriptionStartsAtTsMillis &&
    a.subscriptionExpiresAtTsMillis === b.subscriptionExpiresAtTsMillis &&
    a.subscriptionBackfillVersion === b.subscriptionBackfillVersion
  );
}

function matchesTargetPostImage(
  current: ReturnType<typeof buildPreImage>,
  entry: InventoryEntry
): boolean {
  if (!entry.postImage) return false;
  return (
    current.subscriptionStatus === entry.postImage.subscriptionStatus &&
    current.subscriptionStartsAt === entry.postImage.subscriptionStartsAt &&
    current.subscriptionExpiresAt === entry.postImage.subscriptionExpiresAt &&
    current.subscriptionStartsAtTsMillis === entry.postImage.subscriptionStartsAtTsMillis &&
    current.subscriptionExpiresAtTsMillis === entry.postImage.subscriptionExpiresAtTsMillis &&
    current.subscriptionBackfillVersion === entry.postImage.subscriptionBackfillVersion
  );
}

type SingleOrgOutcome =
  | { outcome: 'APPLIED' }
  | { outcome: 'SKIPPED_IDEMPOTENT' }
  | { outcome: 'CONFLICT'; reason: string }
  | { outcome: 'UNEXPECTED_CHANGE'; reason: string }
  | { outcome: 'FAILED'; reason: string };

async function processSingleOrgAtomic(
  db: Firestore,
  runId: string,
  manifestHash: string,
  actor: BackfillActor,
  entry: InventoryEntry,
  lockCtx: ActiveLockContext,
  options: {
    allowRetryFailed?: boolean;
    skipExistingConflict?: boolean;
    hooks?: ExecutionHooks;
  }
): Promise<SingleOrgOutcome> {
  const orgRef = db.collection('organizations').doc(entry.orgId);
  const itemRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId).collection('items').doc(entry.orgId);

  try {
    if (options.hooks?.onSimulateOrgFailure) {
      await options.hooks.onSimulateOrgFailure(entry.orgId);
    }

    return await db.runTransaction<SingleOrgOutcome>(async (tx) => {
      // Section 3 invariant: validate active lock, ownerId, mode, and fencingToken inside the transaction
      const [, orgSnap, itemSnap] = await Promise.all([
        validateInTransaction(tx, db, {
          runId,
          mode: 'BACKFILL',
          actor,
          ownerId: lockCtx.ownerId,
          expectedFencingToken: lockCtx.fencingToken,
          nowMs: lockCtx.nowMs,
          timingPolicy: lockCtx.timingPolicy,
        }),
        tx.get(orgRef),
        tx.get(itemRef),
      ]);

      if (itemSnap.exists) {
        const existingItem = itemSnap.data() as BackfillExecutionItem;
        if (existingItem.status === 'APPLIED' || existingItem.status === 'SKIPPED_IDEMPOTENT') {
          return { outcome: 'SKIPPED_IDEMPOTENT' };
        }
        if (existingItem.status === 'CONFLICT' && options.skipExistingConflict) {
          return { outcome: 'CONFLICT', reason: 'Previously recorded conflict skipped on resume' };
        }
        if (existingItem.status === 'FAILED' && !options.allowRetryFailed) {
          return { outcome: 'FAILED', reason: existingItem.errorMessage || 'Previously failed' };
        }
      }

      if (!orgSnap.exists) {
        const unexpectedItem: BackfillExecutionItem = {
          runId,
          orgId: entry.orgId,
          manifestHash,
          status: 'CONFLICT',
          preImage: entry.preImage,
          postImage: entry.postImage,
          expectedDocUpdateTimeMs: entry.docUpdateTimeMs,
          errorMessage: 'UNEXPECTED_CHANGE: Organization disappeared after snapshot',
        };
        tx.set(itemRef, unexpectedItem);
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ORG_CONFLICT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash,
          orgId: entry.orgId,
          outcome: 'UNEXPECTED_CHANGE',
          details: { reason: unexpectedItem.errorMessage },
        });
        return { outcome: 'UNEXPECTED_CHANGE', reason: unexpectedItem.errorMessage! };
      }

      const currentPreImage = buildPreImage(orgSnap.data()!);
      const currentUpdateMs = orgSnap.updateTime ? orgSnap.updateTime.toMillis() : null;

      if (matchesTargetPostImage(currentPreImage, entry)) {
        if (!itemSnap.exists) {
          const skipItem: BackfillExecutionItem = {
            runId,
            orgId: entry.orgId,
            manifestHash,
            status: 'SKIPPED_IDEMPOTENT',
            preImage: entry.preImage,
            postImage: entry.postImage,
            expectedDocUpdateTimeMs: entry.docUpdateTimeMs,
          };
          tx.create(itemRef, skipItem);
        }
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ORG_SKIPPED_IDEMPOTENT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash,
          orgId: entry.orgId,
          outcome: 'SKIPPED_IDEMPOTENT',
        });
        return { outcome: 'SKIPPED_IDEMPOTENT' };
      }

      const updateTimeDrifted =
        entry.docUpdateTimeMs !== null &&
        currentUpdateMs !== null &&
        entry.docUpdateTimeMs !== currentUpdateMs;

      if (!preImagesEqual(currentPreImage, entry.preImage) || updateTimeDrifted) {
        const reason = !preImagesEqual(currentPreImage, entry.preImage)
          ? 'CONFLICT_PREIMAGE_MISMATCH: Organization subscription mutated concurrently'
          : 'CONFLICT_UPDATETIME_DRIFT: Organization modified concurrently since inventory snapshot';

        const conflictItem: BackfillExecutionItem = {
          runId,
          orgId: entry.orgId,
          manifestHash,
          status: 'CONFLICT',
          preImage: entry.preImage,
          postImage: entry.postImage,
          expectedDocUpdateTimeMs: entry.docUpdateTimeMs,
          errorMessage: reason,
        };
        tx.set(itemRef, conflictItem);
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ORG_CONFLICT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash,
          orgId: entry.orgId,
          outcome: 'CONFLICT',
          details: {
            reason,
            expectedUpdateTimeMs: entry.docUpdateTimeMs,
            observedUpdateTimeMs: currentUpdateMs,
          },
        });
        return { outcome: 'CONFLICT', reason };
      }

      if (!entry.postImage) {
        return { outcome: 'FAILED', reason: 'MISSING_TARGET_POST_IMAGE' };
      }

      // Fault injection test hook prior to transaction mutations committing
      if (options.hooks?.beforeOrgTransactionCommit) {
        await options.hooks.beforeOrgTransactionCommit(entry.orgId, tx);
      }

      const post = entry.postImage;
      tx.update(orgRef, {
        subscriptionStartsAtTs: Timestamp.fromMillis(post.subscriptionStartsAtTsMillis),
        subscriptionExpiresAtTs: Timestamp.fromMillis(post.subscriptionExpiresAtTsMillis),
        subscriptionBackfillVersion: post.subscriptionBackfillVersion,
        updatedAt: FieldValue.serverTimestamp(),
      });

      const appliedAtIso = new Date().toISOString();
      const appliedItem: BackfillExecutionItem = {
        runId,
        orgId: entry.orgId,
        manifestHash,
        status: 'APPLIED',
        preImage: entry.preImage,
        postImage: post,
        expectedDocUpdateTimeMs: entry.docUpdateTimeMs,
        appliedAtIso,
        appliedBy: actor.actorId,
      };
      tx.set(itemRef, appliedItem);

      appendAuditEventInTx(db, tx, {
        runId,
        eventType: 'ORG_APPLIED',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash,
        orgId: entry.orgId,
        outcome: 'APPLIED',
        details: {
          subscriptionStartsAtTsMillis: post.subscriptionStartsAtTsMillis,
          subscriptionExpiresAtTsMillis: post.subscriptionExpiresAtTsMillis,
          subscriptionBackfillVersion: post.subscriptionBackfillVersion,
        },
      });

      return { outcome: 'APPLIED' };
    });
  } catch (err) {
    // Never mask stale-lock / fencing-token rejections as retryable org failures
    if (err instanceof RunLockError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    await db.runTransaction(async (tx) => {
      const [, existing] = await Promise.all([
        validateInTransaction(tx, db, {
          runId,
          mode: 'BACKFILL',
          actor,
          ownerId: lockCtx.ownerId,
          expectedFencingToken: lockCtx.fencingToken,
          nowMs: lockCtx.nowMs,
          timingPolicy: lockCtx.timingPolicy,
        }),
        tx.get(itemRef),
      ]);
      if (!existing.exists || existing.data()?.status !== 'APPLIED') {
        const failedItem: BackfillExecutionItem = {
          runId,
          orgId: entry.orgId,
          manifestHash,
          status: 'FAILED',
          preImage: entry.preImage,
          postImage: entry.postImage,
          expectedDocUpdateTimeMs: entry.docUpdateTimeMs,
          errorMessage: message,
        };
        tx.set(itemRef, failedItem);
      }
      appendAuditEventInTx(db, tx, {
        runId,
        eventType: 'ORG_FAILED',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash,
        orgId: entry.orgId,
        outcome: 'FAILED',
        details: { error: message },
      });
    });

    return { outcome: 'FAILED', reason: message };
  }
}

async function runBatchedEntries(
  db: Firestore,
  runId: string,
  manifestHash: string,
  actor: BackfillActor,
  eligibleEntries: InventoryEntry[],
  policy: StopPolicyConfig,
  lockCtx: ActiveLockContext,
  options: {
    allowRetryFailed?: boolean;
    skipExistingConflict?: boolean;
    hooks?: ExecutionHooks;
  }
): Promise<ExecuteBackfillResult> {
  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);

  const appliedOrgIds: string[] = [];
  const skippedIdempotentOrgIds: string[] = [];
  const conflictedOrgIds: string[] = [];
  const failedOrgIds: string[] = [];
  const touchedSet = new Set<string>();

  let stopReason: BackfillStopReason | undefined;
  let stoppedAtOrgId: string | undefined;

  for (let start = 0; start < eligibleEntries.length; start += policy.batchSize) {
    const batch = eligibleEntries.slice(start, start + policy.batchSize);
    const batchIndex = Math.floor(start / policy.batchSize);
    if (options.hooks?.beforeBatchStart) {
      await options.hooks.beforeBatchStart(
        batchIndex,
        batch.map((e) => e.orgId)
      );
    }

    for (const entry of batch) {
      touchedSet.add(entry.orgId);
      const res = await processSingleOrgAtomic(db, runId, manifestHash, actor, entry, lockCtx, options);

      if (res.outcome === 'APPLIED') {
        appliedOrgIds.push(entry.orgId);
      } else if (res.outcome === 'SKIPPED_IDEMPOTENT') {
        skippedIdempotentOrgIds.push(entry.orgId);
      } else if (res.outcome === 'CONFLICT') {
        conflictedOrgIds.push(entry.orgId);
        if (conflictedOrgIds.length > policy.maxConflicts) {
          stopReason = 'CONFLICT_DETECTED';
          stoppedAtOrgId = entry.orgId;
          break;
        }
      } else if (res.outcome === 'UNEXPECTED_CHANGE') {
        conflictedOrgIds.push(entry.orgId);
        if (policy.stopOnUnexpectedChange) {
          stopReason = 'UNEXPECTED_CHANGE';
          stoppedAtOrgId = entry.orgId;
          break;
        }
      } else {
        failedOrgIds.push(entry.orgId);
        if (failedOrgIds.length > policy.maxFailures) {
          stopReason = 'FAILURE_THRESHOLD_EXCEEDED';
          stoppedAtOrgId = entry.orgId;
          break;
        }
      }
    }

    if (stopReason) {
      break;
    }
  }

  const untouchedOrgIds = eligibleEntries
    .map((e) => e.orgId)
    .filter((id) => !touchedSet.has(id));

  const finalStatus = stopReason ? 'STOPPED' : 'COMPLETED';
  const nowIso = new Date().toISOString();

  await db.runTransaction(async (tx) => {
    const { runData: prev } = await validateInTransaction(tx, db, {
      runId,
      mode: 'BACKFILL',
      actor,
      ownerId: lockCtx.ownerId,
      expectedFencingToken: lockCtx.fencingToken,
      nowMs: lockCtx.nowMs,
      timingPolicy: lockCtx.timingPolicy,
    });
    const mergedProcessed = Array.from(
      new Set([...(prev.processedOrgIds ?? []), ...Array.from(touchedSet)])
    );

    const runUpdate: Record<string, unknown> = {
      appliedCount: (prev.appliedCount ?? 0) + appliedOrgIds.length,
      skippedIdempotentCount: (prev.skippedIdempotentCount ?? 0) + skippedIdempotentOrgIds.length,
      conflictCount: (prev.conflictCount ?? 0) + conflictedOrgIds.length,
      failedCount: (prev.failedCount ?? 0) + failedOrgIds.length,
      processedOrgIds: mergedProcessed,
      updatedAtIso: nowIso,
    };
    if (stopReason) {
      runUpdate.stopReason = stopReason;
      runUpdate.stoppedAtOrgId = stoppedAtOrgId;
    }

    tx.update(runRef, runUpdate);

    if (stopReason) {
      appendAuditEventInTx(db, tx, {
        runId,
        eventType: 'RUN_STOPPED',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash,
        targetOrgIds: eligibleEntries.map((e) => e.orgId),
        outcome: finalStatus,
        details: {
          stopReason,
          stoppedAtOrgId,
          appliedCount: appliedOrgIds.length,
          skippedIdempotentCount: skippedIdempotentOrgIds.length,
          conflictCount: conflictedOrgIds.length,
          failedCount: failedOrgIds.length,
          untouchedCount: untouchedOrgIds.length,
        },
      });
    }
  });

  await releaseRunLockInTransaction(db, {
    runId,
    mode: 'BACKFILL',
    actor,
    ownerId: lockCtx.ownerId,
    fencingToken: lockCtx.fencingToken,
    nextStatus: finalStatus,
    reason: stopReason ?? 'ALL_BATCHES_PROCESSED',
    nowMs: lockCtx.nowMs,
  });

  return {
    runId,
    manifestHash,
    status: finalStatus,
    stopReason,
    stoppedAtOrgId,
    alreadyCompleted: false,
    appliedOrgIds,
    skippedIdempotentOrgIds,
    conflictedOrgIds,
    failedOrgIds,
    untouchedOrgIds,
  };
}

/**
 * AT-01 + BF-02 + IAM-01 + AUD-01 + REC-01:
 * Executes forward Subscription Backfill via Firebase Admin SDK on Emulator only.
 */
export async function executeBackfill(
  db: Firestore,
  actor: BackfillActor,
  snapshot: InventorySnapshot,
  options?: {
    runId?: string;
    ownerId?: string;
    stopPolicy?: Partial<StopPolicyConfig>;
    timingPolicy?: Partial<LockTimingPolicy>;
    nowMs?: number;
    hooks?: ExecutionHooks;
    projectId?: string;
  }
): Promise<ExecuteBackfillResult> {
  assertEmulatorOnly(options?.projectId);
  assertAuthorized(actor, 'migration:execute');

  const runId = options?.runId ?? `run_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const ownerId = options?.ownerId ?? `worker_bf_${randomUUID().slice(0, 12)}`;
  await assertAndLockConsistentManifest(db, actor, snapshot, runId);

  const policy: StopPolicyConfig = { ...DEFAULT_STOP_POLICY, ...options?.stopPolicy };
  const eligibleEntries = snapshot.entries.filter((e) => e.eligible);
  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);

  let createdFencingToken: number;
  try {
    const created = await createBackfillRunInTransaction(db, {
      runId,
      manifestHash: snapshot.manifestHash,
      snapshotId: snapshot.snapshotId,
      eligibleEntries,
      actor,
      ownerId,
      mode: 'BACKFILL',
      nowMs: options?.nowMs,
      timingPolicy: options?.timingPolicy,
      projectId: options?.projectId,
    });
    createdFencingToken = created.fencingToken;
  } catch (err) {
    if (!(err instanceof RunLockError) || err.code !== 'RUN_ALREADY_EXISTS') {
      throw err;
    }

    const existing = await db.runTransaction<{ existingRun: BackfillRunRecord }>(async (tx) => {
      const existingSnap = await tx.get(runRef);
      if (!existingSnap.exists) {
        throw err;
      }
      const runData = existingSnap.data() as BackfillRunRecord;
      if (runData.manifestHash !== snapshot.manifestHash) {
        throw new BackfillRunStateError(
          `MANIFEST_MISMATCH: Run "${runId}" already exists with a different manifestHash.`
        );
      }
      if (runData.status === 'COMPLETED') {
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ORG_SKIPPED_IDEMPOTENT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: snapshot.manifestHash,
          outcome: 'RUN_ALREADY_COMPLETED_IDEMPOTENT',
        });
        return { existingRun: runData };
      }
      if (runData.status === 'STOPPED' || runData.status === 'FAILED') {
        throw new BackfillRunStateError(
          `RUN_REQUIRES_RESUME: Run "${runId}" is in "${runData.status}" state; use resumeBackfill().`
        );
      }
      throw new BackfillRunStateError(
        `RUN_STATE_CONFLICT: Run "${runId}" is currently "${runData.status}".`
      );
    });

    return {
      runId,
      manifestHash: existing.existingRun.manifestHash,
      status: 'COMPLETED',
      alreadyCompleted: true,
      appliedOrgIds: [],
      skippedIdempotentOrgIds: existing.existingRun.processedOrgIds,
      conflictedOrgIds: [],
      failedOrgIds: [],
      untouchedOrgIds: [],
    };
  }

  return runBatchedEntries(
    db,
    runId,
    snapshot.manifestHash,
    actor,
    eligibleEntries,
    policy,
    {
      ownerId,
      fencingToken: createdFencingToken,
      nowMs: options?.nowMs,
      timingPolicy: options?.timingPolicy,
    },
    {
      allowRetryFailed: false,
      skipExistingConflict: false,
      hooks: options?.hooks,
    }
  );
}

/**
 * REC-01: Resume a STOPPED or FAILED run via central runLock while strictly preventing
 * re-execution of previously committed (APPLIED) batches/organizations.
 */
export async function resumeBackfill(
  db: Firestore,
  actor: BackfillActor,
  runId: string,
  options?: {
    ownerId?: string;
    stopPolicy?: Partial<StopPolicyConfig>;
    timingPolicy?: Partial<LockTimingPolicy>;
    nowMs?: number;
    skipExistingConflict?: boolean;
    hooks?: ExecutionHooks;
    projectId?: string;
  }
): Promise<ExecuteBackfillResult> {
  assertEmulatorOnly(options?.projectId);
  assertAuthorized(actor, 'migration:resume');

  const ownerId = options?.ownerId ?? `worker_bf_resume_${randomUUID().slice(0, 12)}`;
  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);
  const policy: StopPolicyConfig = { ...DEFAULT_STOP_POLICY, ...options?.stopPolicy };

  const preSnap = await runRef.get();
  if (!preSnap.exists) {
    throw new BackfillRunStateError(`RUN_NOT_FOUND: Backfill run "${runId}" does not exist.`);
  }
  const preData = preSnap.data() as BackfillRunRecord & { eligibleEntries: InventoryEntry[] };
  if (preData.status !== 'STOPPED' && preData.status !== 'FAILED') {
    throw new BackfillRunStateError(
      `RESUME_DENIED: Run "${runId}" has status "${preData.status}". Only STOPPED or FAILED runs can be resumed.`
    );
  }

  const tempSnapshot: InventorySnapshot = {
    snapshotId: preData.snapshotId,
    manifestHash: preData.manifestHash,
    pageSize: 1,
    pageCount: 1,
    totalScanned: preData.eligibleEntries.length,
    eligibleCount: preData.eligibleEntries.length,
    skippedCount: 0,
    consistent: true,
    driftDetected: false,
    driftDetails: [],
    entries: preData.eligibleEntries,
    createdAtIso: preData.createdAtIso,
    createdBy: preData.actorId,
  };
  if (!verifyManifestHash(tempSnapshot)) {
    await appendSystemAuditEvent(db, {
      runId,
      eventType: 'INVENTORY_INCONSISTENT',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: preData.manifestHash,
      outcome: 'RESUME_REJECTED_HASH_MISMATCH',
    });
    throw new BackfillRunStateError('MANIFEST_TAMPERED: Stored manifest entries failed hash check.');
  }

  const acquired = await acquireRunLockInTransaction(db, {
    runId,
    mode: 'BACKFILL',
    actor,
    ownerId,
    nowMs: options?.nowMs,
    timingPolicy: options?.timingPolicy,
    projectId: options?.projectId,
  });

  const { manifestHash, eligibleEntries } = await db.runTransaction<{
    manifestHash: string;
    eligibleEntries: InventoryEntry[];
  }>(async (tx) => {
    const { runData } = await validateInTransaction(tx, db, {
      runId,
      mode: 'BACKFILL',
      actor,
      ownerId,
      expectedFencingToken: acquired.fencingToken,
      nowMs: options?.nowMs,
      timingPolicy: options?.timingPolicy,
    });

    tx.update(runRef, {
      stopReason: FieldValue.delete(),
      stoppedAtOrgId: FieldValue.delete(),
      updatedAtIso: new Date(options?.nowMs ?? Date.now()).toISOString(),
    });

    appendAuditEventInTx(db, tx, {
      runId,
      eventType: 'RUN_RESUMED',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: runData.manifestHash,
      outcome: 'RESUMED',
      details: {
        previousStatus: preData.status,
        previousStopReason: preData.stopReason,
        fencingToken: acquired.fencingToken,
        ownerId,
      },
    });

    return {
      manifestHash: runData.manifestHash,
      eligibleEntries: runData.eligibleEntries,
    };
  });

  return runBatchedEntries(
    db,
    runId,
    manifestHash,
    actor,
    eligibleEntries,
    policy,
    {
      ownerId,
      fencingToken: acquired.fencingToken,
      nowMs: options?.nowMs,
      timingPolicy: options?.timingPolicy,
    },
    {
      allowRetryFailed: true,
      skipExistingConflict: options?.skipExistingConflict ?? true,
      hooks: options?.hooks,
    }
  );
}
