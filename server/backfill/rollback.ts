import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { appendAuditEventInTx, appendSystemAuditEvent } from './auditLog';
import { assertEmulatorOnly } from './emulatorGuard';
import { BACKFILL_RUNS_COLLECTION } from './executor';
import { assertAuthorized } from './iam';
import { buildPreImage } from './inventory';
import {
  acquireRunLockInTransaction,
  releaseRunLockInTransaction,
  validateInTransaction,
  type LockTimingPolicy,
} from './runLock';
import type {
  BackfillActor,
  BackfillExecutionItem,
  BackfillRunRecord,
  ExecuteRollbackResult,
  OrgSubscriptionPostImage,
  OrgSubscriptionPreImage,
  RollbackItemResult,
} from './types';

export class BackfillRollbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackfillRollbackError';
  }
}

function matchesPostImageForRollback(
  current: OrgSubscriptionPreImage,
  preImage: OrgSubscriptionPreImage,
  postImage?: OrgSubscriptionPostImage
): boolean {
  if (!postImage) return false;
  return (
    current.subscriptionStatus === postImage.subscriptionStatus &&
    current.subscriptionStartsAt === postImage.subscriptionStartsAt &&
    current.subscriptionExpiresAt === postImage.subscriptionExpiresAt &&
    current.subscriptionStartsAtTsMillis === postImage.subscriptionStartsAtTsMillis &&
    current.subscriptionExpiresAtTsMillis === postImage.subscriptionExpiresAtTsMillis &&
    current.subscriptionBackfillVersion === postImage.subscriptionBackfillVersion &&
    // Protect newer renewals/vouchers/plan upgrades that mutated subscription plan/voucher fields
    current.plan === preImage.plan &&
    current.maxSites === preImage.maxSites &&
    current.annualPriceUsd === preImage.annualPriceUsd &&
    current.lastVoucherCode === preImage.lastVoucherCode
  );
}

function matchesOriginalPreImage(
  current: OrgSubscriptionPreImage,
  preImage: OrgSubscriptionPreImage
): boolean {
  return (
    current.subscriptionStatus === preImage.subscriptionStatus &&
    current.subscriptionStartsAt === preImage.subscriptionStartsAt &&
    current.subscriptionExpiresAt === preImage.subscriptionExpiresAt &&
    current.plan === preImage.plan &&
    current.maxSites === preImage.maxSites &&
    current.annualPriceUsd === preImage.annualPriceUsd &&
    current.lastVoucherCode === preImage.lastVoucherCode &&
    current.subscriptionStartsAtTsMillis === preImage.subscriptionStartsAtTsMillis &&
    current.subscriptionExpiresAtTsMillis === preImage.subscriptionExpiresAtTsMillis &&
    current.subscriptionBackfillVersion === preImage.subscriptionBackfillVersion
  );
}

/**
 * RB-01: Secure, compare-before-restore rollback bound strictly to an execution runId.
 * Protects newer subscription renewals from being overwritten by restoring older pre-images.
 */
export async function executeRollback(
  db: Firestore,
  actor: BackfillActor,
  runId: string,
  options?: {
    targetOrgIds?: string[];
    ownerId?: string;
    timingPolicy?: Partial<LockTimingPolicy>;
    nowMs?: number;
    projectId?: string;
  }
): Promise<ExecuteRollbackResult> {
  assertEmulatorOnly(options?.projectId);
  assertAuthorized(actor, 'rollback:execute');

  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);
  const runSnap = await runRef.get();
  if (!runSnap.exists) {
    throw new BackfillRollbackError(`RUN_NOT_FOUND: Cannot rollback unknown run "${runId}".`);
  }
  const runData = runSnap.data() as BackfillRunRecord;
  const rollbackRunId = `rb_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const ownerId = options?.ownerId ?? `worker_rb_${randomUUID().slice(0, 12)}`;

  const acquired = await acquireRunLockInTransaction(db, {
    runId,
    mode: 'ROLLBACK',
    actor,
    ownerId,
    nowMs: options?.nowMs,
    timingPolicy: options?.timingPolicy,
    projectId: options?.projectId,
  });

  const itemsSnap = await runRef.collection('items').get();
  const itemOrgIds = itemsSnap.docs.map((d) => d.id);
  const targetOrgIds = options?.targetOrgIds
    ? Array.from(new Set(options.targetOrgIds))
    : Array.from(new Set(itemOrgIds));

  const results: RollbackItemResult[] = [];

  for (const orgId of targetOrgIds) {
    const orgRef = db.collection('organizations').doc(orgId);
    const itemRef = runRef.collection('items').doc(orgId);

    const itemResult = await db.runTransaction<RollbackItemResult>(async (tx) => {
      const [, orgSnap, itemSnap] = await Promise.all([
        validateInTransaction(tx, db, {
          runId,
          mode: 'ROLLBACK',
          actor,
          ownerId,
          expectedFencingToken: acquired.fencingToken,
          nowMs: options?.nowMs,
          timingPolicy: options?.timingPolicy,
        }),
        tx.get(orgRef),
        tx.get(itemRef),
      ]);

      if (!itemSnap.exists) {
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_NOT_APPLIED',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: runData.manifestHash,
          orgId,
          outcome: 'NOT_APPLIED',
          details: { rollbackRunId, reason: 'NO_EXECUTION_RECORD' },
        });
        return { orgId, outcome: 'NOT_APPLIED', reason: 'No execution record found for runId' };
      }

      const item = itemSnap.data() as BackfillExecutionItem;

      if (item.status === 'ROLLED_BACK') {
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_ALREADY_RESTORED',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: item.manifestHash,
          orgId,
          outcome: 'ALREADY_RESTORED',
          details: { rollbackRunId },
        });
        return { orgId, outcome: 'ALREADY_RESTORED', reason: 'Already rolled back previously' };
      }

      if (item.status !== 'APPLIED') {
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_NOT_APPLIED',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: item.manifestHash,
          orgId,
          outcome: 'NOT_APPLIED',
          details: { rollbackRunId, executionStatus: item.status },
        });
        return {
          orgId,
          outcome: 'NOT_APPLIED',
          reason: `Backfill was not applied (status=${item.status})`,
        };
      }

      if (!orgSnap.exists) {
        tx.update(itemRef, {
          rollbackOutcome: 'CONFLICT',
          rollbackRunId,
        });
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_CONFLICT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: item.manifestHash,
          orgId,
          outcome: 'CONFLICT',
          details: { rollbackRunId, reason: 'ORG_MISSING' },
        });
        return { orgId, outcome: 'CONFLICT', reason: 'Target organization no longer exists' };
      }

      const currentPre = buildPreImage(orgSnap.data()!);

      if (matchesOriginalPreImage(currentPre, item.preImage)) {
        tx.update(itemRef, {
          status: 'ROLLED_BACK',
          rollbackOutcome: 'ALREADY_RESTORED',
          rolledBackAtIso: new Date().toISOString(),
          rollbackRunId,
          rollbackBy: actor.actorId,
        });
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_ALREADY_RESTORED',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: item.manifestHash,
          orgId,
          outcome: 'ALREADY_RESTORED',
          details: { rollbackRunId },
        });
        return { orgId, outcome: 'ALREADY_RESTORED', reason: 'Organization already matches pre-image' };
      }

      if (!matchesPostImageForRollback(currentPre, item.preImage, item.postImage)) {
        tx.update(itemRef, {
          rollbackOutcome: 'CONFLICT',
          rollbackRunId,
        });
        appendAuditEventInTx(db, tx, {
          runId,
          eventType: 'ROLLBACK_CONFLICT',
          actorId: actor.actorId,
          actorRole: actor.role,
          manifestHash: item.manifestHash,
          orgId,
          outcome: 'CONFLICT',
          details: {
            rollbackRunId,
            reason: 'NEWER_MUTATION_OR_RENEWAL_DETECTED',
            expectedPostImage: item.postImage,
            observedExpiresAt: currentPre.subscriptionExpiresAt,
            observedLastVoucherCode: currentPre.lastVoucherCode,
            observedStatus: currentPre.subscriptionStatus,
          },
        });
        return {
          orgId,
          outcome: 'CONFLICT',
          reason: 'Compare-before-restore failed: newer subscription renewal/change protected from overwrite',
        };
      }

      // Restore exact pre-image inside transaction
      const pre = item.preImage;
      const restorePatch: Record<string, unknown> = {
        subscriptionStatus: pre.subscriptionStatus,
        subscriptionStartsAt: pre.subscriptionStartsAt,
        subscriptionExpiresAt: pre.subscriptionExpiresAt,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (pre.hadSubscriptionStartsAtTs && pre.subscriptionStartsAtTsMillis !== null) {
        restorePatch.subscriptionStartsAtTs = Timestamp.fromMillis(pre.subscriptionStartsAtTsMillis);
      } else {
        restorePatch.subscriptionStartsAtTs = FieldValue.delete();
      }

      if (pre.hadSubscriptionExpiresAtTs && pre.subscriptionExpiresAtTsMillis !== null) {
        restorePatch.subscriptionExpiresAtTs = Timestamp.fromMillis(pre.subscriptionExpiresAtTsMillis);
      } else {
        restorePatch.subscriptionExpiresAtTs = FieldValue.delete();
      }

      if (pre.hadSubscriptionBackfillVersion && pre.subscriptionBackfillVersion !== null) {
        restorePatch.subscriptionBackfillVersion = pre.subscriptionBackfillVersion;
      } else {
        restorePatch.subscriptionBackfillVersion = FieldValue.delete();
      }

      tx.update(orgRef, restorePatch);
      tx.update(itemRef, {
        status: 'ROLLED_BACK',
        rollbackOutcome: 'RESTORE_ORIGINAL',
        rolledBackAtIso: new Date().toISOString(),
        rollbackRunId,
        rollbackBy: actor.actorId,
      });

      appendAuditEventInTx(db, tx, {
        runId,
        eventType: 'ROLLBACK_RESTORE_ORIGINAL',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash: item.manifestHash,
        orgId,
        outcome: 'RESTORE_ORIGINAL',
        details: { rollbackRunId },
      });

      return { orgId, outcome: 'RESTORE_ORIGINAL' };
    });

    results.push(itemResult);
  }

  const restoredCount = results.filter((r) => r.outcome === 'RESTORE_ORIGINAL').length;
  const notAppliedCount = results.filter((r) => r.outcome === 'NOT_APPLIED').length;
  const alreadyRestoredCount = results.filter((r) => r.outcome === 'ALREADY_RESTORED').length;
  const conflictCount = results.filter((r) => r.outcome === 'CONFLICT').length;

  const afterItemsSnap = await runRef.collection('items').get();
  const hasRemainingApplied = afterItemsSnap.docs.some((d) => d.data()?.status === 'APPLIED');
  const nextStatus = conflictCount > 0 || hasRemainingApplied ? 'ROLLBACK_PARTIAL' : 'ROLLBACK_COMPLETED';

  await releaseRunLockInTransaction(db, {
    runId,
    mode: 'ROLLBACK',
    actor,
    ownerId,
    fencingToken: acquired.fencingToken,
    nextStatus,
    reason: conflictCount > 0 ? 'COMPLETED_WITH_CONFLICTS' : 'COMPLETED',
    nowMs: options?.nowMs,
  });

  if (nextStatus === 'ROLLBACK_PARTIAL') {
    await appendSystemAuditEvent(db, {
      runId,
      eventType: 'ROLLBACK_COMPLETED',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: runData.manifestHash,
      targetOrgIds,
      outcome: conflictCount > 0 ? 'COMPLETED_WITH_CONFLICTS' : 'PARTIAL',
      details: {
        rollbackRunId,
        restoredCount,
        notAppliedCount,
        alreadyRestoredCount,
        conflictCount,
        fencingToken: acquired.fencingToken,
      },
    });
  }

  return {
    runId,
    rollbackRunId,
    results,
    restoredCount,
    notAppliedCount,
    alreadyRestoredCount,
    conflictCount,
  };
}
