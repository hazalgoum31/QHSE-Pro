import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { appendAuditEventInTx } from './auditLog';
import { assertEmulatorOnly } from './emulatorGuard';
import { BACKFILL_RUNS_COLLECTION } from './executor';
import { assertAuthorized } from './iam';
import { buildPreImage, getStoredInventorySnapshot } from './inventory';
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
    current.subscriptionAccessUntilMillis === preImage.subscriptionAccessUntilMillis &&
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
    current.subscriptionAccessUntilMillis === preImage.subscriptionAccessUntilMillis &&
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
    projectId?: string;
    resumeExisting?: boolean;
    hooks?: { beforeFinalize?: () => Promise<void> | void };
  }
): Promise<ExecuteRollbackResult> {
  assertEmulatorOnly(options?.projectId, db);
  assertAuthorized(actor, 'rollback:execute');

  const runRef = db.collection(BACKFILL_RUNS_COLLECTION).doc(runId);
  const initialRunSnap = await runRef.get();
  if (!initialRunSnap.exists) {
    throw new BackfillRollbackError('RUN_NOT_FOUND: Cannot rollback unknown run "' + runId + '".');
  }
  const initialRun = initialRunSnap.data() as BackfillRunRecord;
  const trustedSnapshot = await getStoredInventorySnapshot(db, initialRun.snapshotId);
  if (trustedSnapshot.manifestHash !== initialRun.manifestHash) {
    throw new BackfillRollbackError('MANIFEST_MISMATCH: Run does not match its trusted inventory preview.');
  }

  const runData = await db.runTransaction<BackfillRunRecord>(async (tx) => {
    const runSnap = await tx.get(runRef);
    if (!runSnap.exists) throw new BackfillRollbackError('RUN_NOT_FOUND: Run disappeared before rollback lock.');
    const current = runSnap.data() as BackfillRunRecord;
    if (current.snapshotId !== trustedSnapshot.snapshotId || current.manifestHash !== trustedSnapshot.manifestHash) {
      throw new BackfillRollbackError('MANIFEST_MISMATCH: Run binding changed before rollback lock.');
    }
    if (current.status === 'RUNNING') {
      throw new BackfillRollbackError('ROLLBACK_DENIED: A running Backfill must stop before rollback can begin.');
    }
    if (current.status === 'ROLLING_BACK' || current.status === 'ROLLBACK_PARTIAL') {
      if (!options?.resumeExisting) {
        throw new BackfillRollbackError('ROLLBACK_IN_PROGRESS: Explicit resumeRollback() is required to recover or continue a partial rollback.');
      }
      if (current.status === 'ROLLBACK_PARTIAL') {
        tx.update(runRef, {
          status: 'ROLLING_BACK',
          stateHistory: [
            ...(current.stateHistory ?? []),
            {
              fromStatus: 'ROLLBACK_PARTIAL',
              toStatus: 'ROLLING_BACK',
              reason: 'PARTIAL_ROLLBACK_RESUMED',
              actorId: actor.actorId,
              actorRole: actor.role,
              timestampIso: new Date().toISOString(),
            },
          ],
          updatedAtIso: new Date().toISOString(),
        });
      }
      appendAuditEventInTx(db, tx, {
        runId,
        eventType: 'ROLLBACK_RESUMED',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash: current.manifestHash,
        outcome: current.status === 'ROLLBACK_PARTIAL' ? 'PARTIAL_RESUMED' : 'RESUMED',
      });
      return { ...current, status: 'ROLLING_BACK' };
    }
    if (current.status === 'ROLLBACK_COMPLETED') return current;
    if (current.status !== 'STOPPED' && current.status !== 'FAILED' && current.status !== 'COMPLETED') {
      throw new BackfillRollbackError('ROLLBACK_DENIED: Run status "' + current.status + '" is not eligible for rollback.');
    }

    const nowIso = new Date().toISOString();
    tx.update(runRef, {
      status: 'ROLLING_BACK',
      stateHistory: [
        ...(current.stateHistory ?? []),
        {
          fromStatus: current.status,
          toStatus: 'ROLLING_BACK',
          reason: 'ROLLBACK_LOCK_ACQUIRED',
          actorId: actor.actorId,
          actorRole: actor.role,
          timestampIso: nowIso,
        },
      ],
      updatedAtIso: nowIso,
    });
    appendAuditEventInTx(db, tx, {
      runId,
      eventType: 'ROLLBACK_STARTED',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: current.manifestHash,
      outcome: 'LOCKED',
      details: { rollbackFromStatus: current.status },
    });
    return { ...current, status: 'ROLLING_BACK' };
  });

  const rollbackRunId = 'rb_' + Date.now() + '_' + randomUUID().slice(0, 8);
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
      const [orgSnap, itemSnap] = await Promise.all([tx.get(orgRef), tx.get(itemRef)]);
      if (!itemSnap.exists) {
        appendAuditEventInTx(db, tx, {
          runId, eventType: 'ROLLBACK_NOT_APPLIED', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: runData.manifestHash, orgId, outcome: 'NOT_APPLIED',
          details: { rollbackRunId, reason: 'NO_EXECUTION_RECORD' },
        });
        return { orgId, outcome: 'NOT_APPLIED', reason: 'No execution record found for runId' };
      }

      const item = itemSnap.data() as BackfillExecutionItem;
      if (item.status === 'ROLLED_BACK') {
        appendAuditEventInTx(db, tx, {
          runId, eventType: 'ROLLBACK_ALREADY_RESTORED', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: item.manifestHash, orgId, outcome: 'ALREADY_RESTORED',
          details: { rollbackRunId },
        });
        return { orgId, outcome: 'ALREADY_RESTORED', reason: 'Already rolled back previously' };
      }

      if (item.status !== 'APPLIED') {
        appendAuditEventInTx(db, tx, {
          runId, eventType: 'ROLLBACK_NOT_APPLIED', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: item.manifestHash, orgId, outcome: 'NOT_APPLIED',
          details: { rollbackRunId, executionStatus: item.status },
        });
        return { orgId, outcome: 'NOT_APPLIED', reason: 'Backfill was not applied (status=' + item.status + ')' };
      }

      if (!orgSnap.exists) {
        tx.update(itemRef, { rollbackOutcome: 'CONFLICT', rollbackRunId });
        appendAuditEventInTx(db, tx, {
          runId, eventType: 'ROLLBACK_CONFLICT', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: item.manifestHash, orgId, outcome: 'CONFLICT',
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
          runId, eventType: 'ROLLBACK_ALREADY_RESTORED', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: item.manifestHash, orgId, outcome: 'ALREADY_RESTORED',
          details: { rollbackRunId },
        });
        return { orgId, outcome: 'ALREADY_RESTORED', reason: 'Organization already matches pre-image' };
      }

      if (!matchesPostImageForRollback(currentPre, item.preImage, item.postImage)) {
        tx.update(itemRef, { rollbackOutcome: 'CONFLICT', rollbackRunId });
        appendAuditEventInTx(db, tx, {
          runId, eventType: 'ROLLBACK_CONFLICT', actorId: actor.actorId, actorRole: actor.role,
          manifestHash: item.manifestHash, orgId, outcome: 'CONFLICT',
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

      const pre = item.preImage;
      const restorePatch: Record<string, unknown> = {
        subscriptionStatus: pre.subscriptionStatus,
        subscriptionStartsAt: pre.subscriptionStartsAt,
        subscriptionExpiresAt: pre.subscriptionExpiresAt,
        updatedAt: FieldValue.serverTimestamp(),
      };
      restorePatch.subscriptionStartsAtTs = pre.hadSubscriptionStartsAtTs && pre.subscriptionStartsAtTsMillis !== null
        ? Timestamp.fromMillis(pre.subscriptionStartsAtTsMillis)
        : FieldValue.delete();
      restorePatch.subscriptionExpiresAtTs = pre.hadSubscriptionExpiresAtTs && pre.subscriptionExpiresAtTsMillis !== null
        ? Timestamp.fromMillis(pre.subscriptionExpiresAtTsMillis)
        : FieldValue.delete();
      restorePatch.subscriptionBackfillVersion = pre.hadSubscriptionBackfillVersion && pre.subscriptionBackfillVersion !== null
        ? pre.subscriptionBackfillVersion
        : FieldValue.delete();

      tx.update(orgRef, restorePatch);
      tx.update(itemRef, {
        status: 'ROLLED_BACK',
        rollbackOutcome: 'RESTORE_ORIGINAL',
        rolledBackAtIso: new Date().toISOString(),
        rollbackRunId,
        rollbackBy: actor.actorId,
      });
      appendAuditEventInTx(db, tx, {
        runId, eventType: 'ROLLBACK_RESTORE_ORIGINAL', actorId: actor.actorId, actorRole: actor.role,
        manifestHash: item.manifestHash, orgId, outcome: 'RESTORE_ORIGINAL',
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

  // Test-only synchronization point used to deterministically exercise concurrent
  // rollback finalizers. Production callers do not supply this hook.
  await options?.hooks?.beforeFinalize?.();

  // Read the run and every execution item in the SAME transaction that commits
  // the terminal status and its audit event. Item updates racing this query cause
  // Firestore to retry the transaction, so the terminal state cannot be based on
  // a stale pre-transaction collection snapshot.
  await db.runTransaction(async (tx) => {
    const itemsRef = runRef.collection('items');
    const [snap, allItemsAfterRollback] = await Promise.all([
      tx.get(runRef),
      tx.get(itemsRef),
    ]);
    if (!snap.exists) throw new BackfillRollbackError('RUN_NOT_FOUND: Run disappeared during rollback.');
    const current = snap.data() as BackfillRunRecord;
    const remainingAppliedCount = allItemsAfterRollback.docs.filter(
      (itemDoc) => (itemDoc.data() as BackfillExecutionItem).status === 'APPLIED'
    ).length;
    const finalStatus = remainingAppliedCount > 0 ? 'ROLLBACK_PARTIAL' : 'ROLLBACK_COMPLETED';
    const nowIso = new Date().toISOString();

    if (current.status === 'ROLLING_BACK') {
      tx.update(runRef, {
        status: finalStatus,
        stateHistory: [
          ...(current.stateHistory ?? []),
          {
            fromStatus: 'ROLLING_BACK',
            toStatus: finalStatus,
            reason: finalStatus === 'ROLLBACK_PARTIAL'
              ? 'ROLLBACK_REMAINS_INCOMPLETE'
              : conflictCount > 0 ? 'ROLLBACK_FINISHED_WITH_CONFLICTS' : 'ROLLBACK_FINISHED',
            actorId: actor.actorId,
            actorRole: actor.role,
            timestampIso: nowIso,
          },
        ],
        updatedAtIso: nowIso,
      });
      appendAuditEventInTx(db, tx, {
        runId,
        eventType: finalStatus === 'ROLLBACK_PARTIAL' ? 'ROLLBACK_PARTIAL' : 'ROLLBACK_COMPLETED',
        actorId: actor.actorId,
        actorRole: actor.role,
        manifestHash: runData.manifestHash,
        targetOrgIds,
        outcome: finalStatus === 'ROLLBACK_PARTIAL'
          ? 'PARTIAL_REMAINS'
          : conflictCount > 0 ? 'COMPLETED_WITH_CONFLICTS' : 'COMPLETED',
        details: { rollbackRunId, restoredCount, notAppliedCount, alreadyRestoredCount, conflictCount, remainingAppliedCount },
      });
      return;
    }

    // A competing finalizer may already have committed the same terminal state.
    // Do not append a second terminal audit event or duplicate state transition.
    if (current.status === finalStatus) return;
    throw new BackfillRollbackError(
      'ROLLBACK_STATE_CONFLICT: Run became "' + current.status + '" while finalizing "' + finalStatus + '".'
    );
  });

  return { runId, rollbackRunId, results, restoredCount, notAppliedCount, alreadyRestoredCount, conflictCount };
}


/**
 * Recover an interrupted rollback after the run has already entered ROLLING_BACK.
 * This is deliberately separate from executeRollback so concurrent or accidental
 * duplicate calls cannot silently take over the rollback lock.
 */
export async function resumeRollback(
  db: Firestore,
  actor: BackfillActor,
  runId: string,
  options?: {
    targetOrgIds?: string[];
    projectId?: string;
    hooks?: { beforeFinalize?: () => Promise<void> | void };
  }
): Promise<ExecuteRollbackResult> {
  return executeRollback(db, actor, runId, { ...options, resumeExisting: true });
}
