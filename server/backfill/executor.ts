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
      const [orgSnap, itemSnap] = await Promise.all([tx.get(orgRef), tx.get(itemRef)]);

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
    const message = err instanceof Error ? err.message : String(err);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(itemRef);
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
      const res = await processSingleOrgAtomic(db, runId, manifestHash, actor, entry, options);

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
    const snap = await tx.get(runRef);
    const prev = snap.data() as BackfillRunRecord;
    const mergedProcessed = Array.from(
      new Set([...(prev.processedOrgIds ?? []), ...Array.from(touchedSet)])
    );

    const transition = {
      fromStatus: prev.status,
      toStatus: finalStatus,
      reason: stopReason ?? 'ALL_BATCHES_PROCESSED',
      actorId: actor.actorId,
      actorRole: actor.role,
      timestampIso: nowIso,
    };

    const runUpdate: Record<string, unknown> = {
      status: finalStatus,
      appliedCount: (prev.appliedCount ?? 0) + appliedOrgIds.length,
      skippedIdempotentCount: (prev.skippedIdempotentCount ?? 0) + skippedIdempotentOrgIds.length,
      conflictCount: (prev.conflictCount ?? 0) + conflictedOrgIds.length,
      failedCount: (prev.failedCount ?? 0) + failedOrgIds.length,
      processedOrgIds: mergedProcessed,
      stateHistory: [...(prev.stateHistory ?? []), transition],
      updatedAtIso: nowIso,
    };
    if (stopReason) {
      runUpdate.stopReason = stopReason;
      runUpdate.stoppedAtOrgId = stoppedAtOrgId;
    }

    tx.update(runRef, runUpdate);

    appendAuditEventInTx(db, tx, {
      runId,
      eventType: stopReason ? 'RUN_STOPPED' : 'RUN_COMPLETED',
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
    stopPolicy?: Partial<StopPolicyConfig>;
    hooks?: ExecutionHooks;
    projectId?: string;
  }
): Promise<ExecuteBackfillResult> {
  assertEmulatorOnly(options?.projectId);
  assertAuthorized(actor, 'migration:execute');

  const runId = options?.runId ?? `run_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await assertAndLockConsistentManifest(db, actor, snapshot, runId);

  const policy: StopPolicyConfig = { ...DEFAULT_STOP_POLICY, ...options?.stopPolicy };
  const eligibleEntries = snapshot.entries.filter((e) => e.eligible);
  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);
  const nowIso = new Date().toISOString();

  // Check for idempotent replay or invalid existing state
  const replayOutcome = await db.runTransaction<{
    mode: 'START' | 'ALREADY_COMPLETED';
    existingRun?: BackfillRunRecord;
  }>(async (tx) => {
    const existingSnap = await tx.get(runRef);
    if (existingSnap.exists) {
      const existing = existingSnap.data() as BackfillRunRecord;
      if (existing.manifestHash !== snapshot.manifestHash) {
        throw new BackfillRunStateError(
          `MANIFEST_MISMATCH: Run "${runId}" already exists with a different manifestHash.`
        );
      }
      if (existing.status === 'COMPLETED') {
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ORG_SKIPPED_IDEMPOTENT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: snapshot.manifestHash,
          outcome: 'RUN_ALREADY_COMPLETED_IDEMPOTENT',
        });
        return { mode: 'ALREADY_COMPLETED', existingRun: existing };
      }
      if (existing.status === 'STOPPED' || existing.status === 'FAILED') {
        throw new BackfillRunStateError(
          `RUN_REQUIRES_RESUME: Run "${runId}" is in "${existing.status}" state; use resumeBackfill().`
        );
      }
      throw new BackfillRunStateError(
        `RUN_STATE_CONFLICT: Run "${runId}" is currently "${existing.status}".`
      );
    }

    const newRun: BackfillRunRecord & { eligibleEntries: InventoryEntry[] } = {
      runId,
      manifestHash: snapshot.manifestHash,
      snapshotId: snapshot.snapshotId,
      status: 'RUNNING',
      actorId: actor.actorId,
      actorRole: actor.role,
      totalEligible: eligibleEntries.length,
      appliedCount: 0,
      skippedIdempotentCount: 0,
      conflictCount: 0,
      failedCount: 0,
      processedOrgIds: [],
      eligibleEntries,
      stateHistory: [
        {
          fromStatus: 'NONE',
          toStatus: 'RUNNING',
          reason: 'INITIAL_EXECUTION',
          actorId: actor.actorId,
          actorRole: actor.role,
          timestampIso: nowIso,
        },
      ],
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    tx.create(runRef, newRun);
    appendAuditEventInTx(db, tx, {
      runId,
      eventType: 'RUN_STARTED',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: snapshot.manifestHash,
      targetOrgIds: eligibleEntries.map((e) => e.orgId),
      outcome: 'RUNNING',
      details: { totalEligible: eligibleEntries.length, batchSize: policy.batchSize },
    });

    return { mode: 'START' };
  });

  if (replayOutcome.mode === 'ALREADY_COMPLETED') {
    const existing = replayOutcome.existingRun!;
    return {
      runId,
      manifestHash: existing.manifestHash,
      status: 'COMPLETED',
      alreadyCompleted: true,
      appliedOrgIds: [],
      skippedIdempotentOrgIds: existing.processedOrgIds,
      conflictedOrgIds: [],
      failedOrgIds: [],
      untouchedOrgIds: [],
    };
  }

  return runBatchedEntries(db, runId, snapshot.manifestHash, actor, eligibleEntries, policy, {
    allowRetryFailed: false,
    skipExistingConflict: false,
    hooks: options?.hooks,
  });
}

/**
 * REC-01: Resume a STOPPED or FAILED run while strictly preventing re-execution
 * of previously committed (APPLIED) batches/organizations.
 */
export async function resumeBackfill(
  db: Firestore,
  actor: BackfillActor,
  runId: string,
  options?: {
    stopPolicy?: Partial<StopPolicyConfig>;
    skipExistingConflict?: boolean;
    hooks?: ExecutionHooks;
    projectId?: string;
  }
): Promise<ExecuteBackfillResult> {
  assertEmulatorOnly(options?.projectId);
  assertAuthorized(actor, 'migration:resume');

  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);
  const policy: StopPolicyConfig = { ...DEFAULT_STOP_POLICY, ...options?.stopPolicy };
  const nowIso = new Date().toISOString();

  const { manifestHash, eligibleEntries } = await db.runTransaction<{
    manifestHash: string;
    eligibleEntries: InventoryEntry[];
  }>(async (tx) => {
    const snap = await tx.get(runRef);
    if (!snap.exists) {
      throw new BackfillRunStateError(`RUN_NOT_FOUND: Backfill run "${runId}" does not exist.`);
    }
    const runData = snap.data() as BackfillRunRecord & { eligibleEntries: InventoryEntry[] };
    if (runData.status !== 'STOPPED' && runData.status !== 'FAILED') {
      throw new BackfillRunStateError(
        `RESUME_DENIED: Run "${runId}" has status "${runData.status}". Only STOPPED or FAILED runs can be resumed.`
      );
    }

    const tempSnapshot: InventorySnapshot = {
      snapshotId: runData.snapshotId,
      manifestHash: runData.manifestHash,
      pageSize: 1,
      pageCount: 1,
      totalScanned: runData.eligibleEntries.length,
      eligibleCount: runData.eligibleEntries.length,
      skippedCount: 0,
      consistent: true,
      driftDetected: false,
      driftDetails: [],
      entries: runData.eligibleEntries,
      createdAtIso: runData.createdAtIso,
      createdBy: runData.actorId,
    };
    if (!verifyManifestHash(tempSnapshot)) {
      await appendSystemAuditEvent(db, {
        runId,
        eventType: 'INVENTORY_INCONSISTENT',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash: runData.manifestHash,
        outcome: 'RESUME_REJECTED_HASH_MISMATCH',
      });
      throw new BackfillRunStateError('MANIFEST_TAMPERED: Stored manifest entries failed hash check.');
    }

    const transition = {
      fromStatus: runData.status,
      toStatus: 'RUNNING' as const,
      reason: 'RESUMED_AFTER_STOP',
      actorId: actor.actorId,
      actorRole: actor.role,
      timestampIso: nowIso,
    };

    tx.update(runRef, {
      status: 'RUNNING',
      stopReason: FieldValue.delete(),
      stoppedAtOrgId: FieldValue.delete(),
      stateHistory: [...(runData.stateHistory ?? []), transition],
      updatedAtIso: nowIso,
    });

    appendAuditEventInTx(db, tx, {
      runId,
      eventType: 'RUN_RESUMED',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: runData.manifestHash,
      outcome: 'RESUMED',
      details: { previousStatus: runData.status, previousStopReason: runData.stopReason },
    });

    return {
      manifestHash: runData.manifestHash,
      eligibleEntries: runData.eligibleEntries,
    };
  });

  return runBatchedEntries(db, runId, manifestHash, actor, eligibleEntries, policy, {
    allowRetryFailed: true,
    skipExistingConflict: options?.skipExistingConflict ?? true,
    hooks: options?.hooks,
  });
}
