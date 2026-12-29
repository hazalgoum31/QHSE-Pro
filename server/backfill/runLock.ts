import { randomUUID } from 'node:crypto';
import {
  FieldValue,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';
import { BACKFILL_AUDIT_COLLECTION } from './auditLog';
import { assertEmulatorOnly } from './emulatorGuard';
import { assertAuthorized } from './iam';
import type { BackfillActor, BackfillRole, InventoryEntry } from './types';

export const RUNS_COLLECTION = 'backfillRuns';

export type LockMode = 'BACKFILL' | 'ROLLBACK';

export type ManagedRunStatus =
  | 'PLANNED'
  | 'RUNNING'
  | 'STOPPED'
  | 'FAILED'
  | 'COMPLETED'
  | 'ROLLING_BACK'
  | 'ROLLBACK_PARTIAL'
  | 'ROLLBACK_COMPLETED'
  | 'ROLLED_BACK';

export type RunLockAuditEventType =
  | 'RUN_STARTED'
  | 'RUN_COMPLETED'
  | 'ROLLBACK_STARTED'
  | 'ROLLBACK_COMPLETED'
  | 'RUN_LOCK_ACQUIRED'
  | 'RUN_LOCK_RENEWED'
  | 'RUN_LOCK_RELEASED'
  | 'RUN_LOCK_TAKEN_OVER';

/**
 * Documented Timing & Clock-Skew Safety Policy:
 * - Time source: Epoch milliseconds (`nowMs`, defaulting to `Date.now()` in production/emulator),
 *   paired with persisted `leaseExpiresAtMs` inside `backfillRuns/{runId}`.
 * - Expected clock skew (`defaultClockSkewMs`): 2,000 ms across distributed workers.
 * - Expected max transaction commit duration (`defaultMaxTxDurationMs`): 3,000 ms.
 * - Derived safety margin (`safetyMarginMs = clockSkewMs + maxTxDurationMs = 5,000 ms`).
 *
 * IMPORTANT SECURITY INVARIANT:
 * Wall-clock time checks and `safetyMarginMs` are NEVER treated as an absolute guarantee of
 * server commit time. Every protected write MUST call `validateInTransaction(tx, ...)` inside
 * the same Firestore Transaction so Firestore serializability + `run.fencingToken` + `ownerId`
 * + `mode` atomically reject stale writers even under severe clock drift or GC pauses.
 */
export interface LockTimingPolicy {
  leaseTtlMs: number;
  clockSkewMs: number;
  maxTxDurationMs: number;
  safetyMarginMs: number;
}

export const LOCK_TIMING_DOCUMENTATION = {
  timeSource: 'Epoch milliseconds (Date.now() or deterministic test clock) persisted as leaseExpiresAtMs',
  defaultClockSkewMs: 2_000,
  defaultMaxTxDurationMs: 3_000,
  defaultSafetyMarginMs: 5_000,
  defaultLeaseTtlMs: 30_000,
  commitTimeGuaranteeNote:
    'Time checks + safetyMarginMs alone do not guarantee commit-time ordering; they are always combined with atomic Firestore Transaction verification of run.status, run.fencingToken, and lock.ownerId.',
} as const;

export const DEFAULT_LOCK_TIMING_POLICY: LockTimingPolicy = {
  leaseTtlMs: LOCK_TIMING_DOCUMENTATION.defaultLeaseTtlMs,
  clockSkewMs: LOCK_TIMING_DOCUMENTATION.defaultClockSkewMs,
  maxTxDurationMs: LOCK_TIMING_DOCUMENTATION.defaultMaxTxDurationMs,
  safetyMarginMs: LOCK_TIMING_DOCUMENTATION.defaultSafetyMarginMs,
};

export const FINAL_RUN_STATUSES: ReadonlySet<ManagedRunStatus> = new Set<ManagedRunStatus>([
  'COMPLETED',
  'ROLLBACK_COMPLETED',
  'ROLLED_BACK',
]);

export const STATE_ACQUISITION_MATRIX: Record<
  LockMode,
  {
    allowedExistingStatuses: ReadonlySet<ManagedRunStatus>;
    targetStatus: ManagedRunStatus;
    rejectedStatuses: ReadonlySet<ManagedRunStatus>;
  }
> = {
  BACKFILL: {
    allowedExistingStatuses: new Set<ManagedRunStatus>(['PLANNED', 'STOPPED', 'FAILED', 'RUNNING']),
    targetStatus: 'RUNNING',
    rejectedStatuses: new Set<ManagedRunStatus>([
      'COMPLETED',
      'ROLLING_BACK',
      'ROLLBACK_PARTIAL',
      'ROLLBACK_COMPLETED',
      'ROLLED_BACK',
    ]),
  },
  ROLLBACK: {
    allowedExistingStatuses: new Set<ManagedRunStatus>([
      'STOPPED',
      'FAILED',
      'COMPLETED',
      'ROLLBACK_PARTIAL',
      'ROLLING_BACK',
    ]),
    targetStatus: 'ROLLING_BACK',
    rejectedStatuses: new Set<ManagedRunStatus>([
      'PLANNED',
      'RUNNING',
      'ROLLBACK_COMPLETED',
      'ROLLED_BACK',
    ]),
  },
};

export interface RunLockRecord {
  status: 'ACTIVE' | 'RELEASED';
  mode: LockMode;
  ownerId: string;
  actorId: string;
  actorRole: BackfillRole;
  fencingToken: number;
  acquiredAtMs: number;
  renewedAtMs: number;
  leaseExpiresAtMs: number;
  releasedAtMs?: number;
  heartbeatCount: number;
}

export interface ManagedRunStateTransition {
  fromStatus: ManagedRunStatus | 'NONE';
  toStatus: ManagedRunStatus;
  reason: string;
  actorId: string;
  actorRole: BackfillRole;
  ownerId: string;
  fencingToken: number;
  timestampIso: string;
}

export interface ManagedBackfillRunDoc {
  runId: string;
  manifestHash: string;
  snapshotId: string;
  status: ManagedRunStatus;
  fencingToken: number;
  lock: RunLockRecord;
  retiredOwnerIds: string[];
  actorId: string;
  actorRole: BackfillRole;
  totalEligible: number;
  appliedCount: number;
  skippedIdempotentCount: number;
  conflictCount: number;
  failedCount: number;
  processedOrgIds: string[];
  eligibleEntries: InventoryEntry[];
  stateHistory: ManagedRunStateTransition[];
  createdAtIso: string;
  updatedAtIso: string;
}

export type RunLockErrorCode =
  | 'INVALID_INPUT'
  | 'ROLLBACK_CREATION_FORBIDDEN'
  | 'RUN_ALREADY_EXISTS'
  | 'RUN_NOT_FOUND'
  | 'INVALID_RUN_STATE'
  | 'FINAL_RUN_STATE'
  | 'LOCK_STATE_INCONSISTENT'
  | 'LOCK_HELD_BY_OTHER_OWNER'
  | 'LOCK_NOT_ACTIVE'
  | 'OWNER_ID_REUSE_FORBIDDEN'
  | 'FENCING_TOKEN_REQUIRED'
  | 'FENCING_TOKEN_MISMATCH'
  | 'OWNER_MISMATCH'
  | 'ACTOR_MISMATCH'
  | 'MODE_MISMATCH'
  | 'LEASE_EXPIRED'
  | 'LEASE_IN_SAFETY_MARGIN'
  | 'TAKEOVER_IN_SAFETY_MARGIN';

export class RunLockError extends Error {
  public readonly code: RunLockErrorCode;

  constructor(code: RunLockErrorCode, message: string) {
    super(message);
    this.name = 'RunLockError';
    this.code = code;
  }
}

export interface CreateBackfillRunInput {
  runId: string;
  manifestHash: string;
  snapshotId: string;
  eligibleEntries: InventoryEntry[];
  actor: BackfillActor;
  ownerId: string;
  mode?: 'BACKFILL';
  nowMs?: number;
  timingPolicy?: Partial<LockTimingPolicy>;
  projectId?: string;
  beforeCommitHook?: (tx: Transaction) => Promise<void> | void;
}

export interface CreateBackfillRunResult {
  runId: string;
  status: 'RUNNING';
  fencingToken: 1;
  lock: RunLockRecord;
}

export interface AcquireLockInput {
  runId: string;
  mode: LockMode;
  actor: BackfillActor;
  ownerId: string;
  expectedFencingToken?: number;
  nowMs?: number;
  timingPolicy?: Partial<LockTimingPolicy>;
  projectId?: string;
  beforeCommitHook?: (tx: Transaction) => Promise<void> | void;
}

export interface AcquireLockResult {
  runId: string;
  status: ManagedRunStatus;
  fencingToken: number;
  lock: RunLockRecord;
  outcome: 'ACQUIRED' | 'TAKEN_OVER' | 'IDEMPOTENT_RETRY';
}

export interface ValidateInTransactionInput {
  runId: string;
  mode: LockMode;
  actor: BackfillActor;
  ownerId: string;
  expectedFencingToken: number;
  nowMs?: number;
  timingPolicy?: Partial<LockTimingPolicy>;
}

export interface ValidatedTransactionContext {
  runRef: DocumentReference<DocumentData>;
  runData: ManagedBackfillRunDoc;
  lock: RunLockRecord;
  fencingToken: number;
  nowMs: number;
}

export interface RenewLockInput {
  runId: string;
  mode: LockMode;
  actor: BackfillActor;
  ownerId: string;
  fencingToken: number;
  nowMs?: number;
  timingPolicy?: Partial<LockTimingPolicy>;
  projectId?: string;
}

export interface ReleaseLockInput {
  runId: string;
  mode: LockMode;
  actor: BackfillActor;
  ownerId: string;
  fencingToken: number;
  nextStatus?: ManagedRunStatus;
  reason?: string;
  nowMs?: number;
  projectId?: string;
}

export interface ReleaseLockResult {
  runId: string;
  status: ManagedRunStatus;
  fencingToken: number;
  lock: RunLockRecord;
  idempotentNoOp: boolean;
}

function resolveTimingPolicy(override?: Partial<LockTimingPolicy>): LockTimingPolicy {
  const clockSkewMs = Math.max(0, override?.clockSkewMs ?? DEFAULT_LOCK_TIMING_POLICY.clockSkewMs);
  const maxTxDurationMs = Math.max(
    0,
    override?.maxTxDurationMs ?? DEFAULT_LOCK_TIMING_POLICY.maxTxDurationMs
  );
  const safetyMarginMs = Math.max(
    0,
    override?.safetyMarginMs ?? clockSkewMs + maxTxDurationMs
  );
  const leaseTtlMs = Math.max(
    safetyMarginMs + 1,
    override?.leaseTtlMs ?? DEFAULT_LOCK_TIMING_POLICY.leaseTtlMs
  );

  return {
    leaseTtlMs,
    clockSkewMs,
    maxTxDurationMs,
    safetyMarginMs,
  };
}

function assertValidOwnerId(ownerId: string): void {
  if (typeof ownerId !== 'string' || ownerId.trim().length < 4 || ownerId.length > 128) {
    throw new RunLockError(
      'INVALID_INPUT',
      'ownerId must be a unique non-empty string between 4 and 128 characters.'
    );
  }
}

function assertValidRunId(runId: string): void {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{3,128}$/.test(runId)) {
    throw new RunLockError('INVALID_INPUT', `Invalid runId "${runId}".`);
  }
}

function assertActorForMode(actor: BackfillActor, mode: LockMode, isResume = false): void {
  if (mode === 'BACKFILL') {
    assertAuthorized(actor, isResume ? 'migration:resume' : 'migration:execute');
    return;
  }
  assertAuthorized(actor, 'rollback:execute');
}

function appendLockAuditInTx(
  db: Firestore,
  tx: Transaction,
  input: {
    runId: string;
    eventType: RunLockAuditEventType;
    actor: BackfillActor;
    ownerId: string;
    mode: LockMode;
    fencingToken: number;
    manifestHash: string;
    outcome: string;
    nowMs: number;
    details?: Record<string, unknown>;
  }
): string {
  const eventId = `aud_${input.nowMs}_${randomUUID().slice(0, 12)}`;
  const ref = db.collection(BACKFILL_AUDIT_COLLECTION).doc(eventId);
  tx.create(ref, {
    eventId,
    runId: input.runId,
    eventType: input.eventType,
    actorId: input.actor.actorId,
    actorRole: input.actor.role,
    ownerId: input.ownerId,
    mode: input.mode,
    fencingToken: input.fencingToken,
    timestampIso: new Date(input.nowMs).toISOString(),
    manifestHash: input.manifestHash,
    outcome: input.outcome,
    details: input.details ?? {},
    createdAt: FieldValue.serverTimestamp(),
  });
  return eventId;
}

/**
 * Verifies strict bijection & monotonic integrity between `run.fencingToken` and `run.lock`.
 */
function assertLockCounterConsistency(run: Partial<ManagedBackfillRunDoc>): {
  fencingToken: number;
  lock: RunLockRecord;
} {
  const hasToken = typeof run.fencingToken === 'number';
  const hasLock = Boolean(run.lock && typeof run.lock === 'object');

  if (!hasToken && !hasLock) {
    throw new RunLockError(
      'LOCK_STATE_INCONSISTENT',
      'Both durable fencingToken and lock record are missing.'
    );
  }
  if (!hasToken && hasLock) {
    throw new RunLockError(
      'LOCK_STATE_INCONSISTENT',
      'Lock record exists without a durable run.fencingToken counter.'
    );
  }
  if (hasToken && !hasLock) {
    throw new RunLockError(
      'LOCK_STATE_INCONSISTENT',
      'Durable run.fencingToken counter exists without a consistent lock record.'
    );
  }

  const token = run.fencingToken!;
  const lock = run.lock!;

  if (!Number.isInteger(token) || token < 1) {
    throw new RunLockError(
      'LOCK_STATE_INCONSISTENT',
      `Durable fencingToken (${token}) must be a positive integer >= 1.`
    );
  }

  if (lock.fencingToken !== token) {
    throw new RunLockError(
      'LOCK_STATE_INCONSISTENT',
      `Lock fencingToken (${lock.fencingToken}) mismatches durable run.fencingToken (${token}).`
    );
  }

  if (lock.status !== 'ACTIVE' && lock.status !== 'RELEASED') {
    throw new RunLockError('LOCK_STATE_INCONSISTENT', `Invalid lock status "${String(lock.status)}".`);
  }

  return { fencingToken: token, lock };
}

/**
 * Section 2: Atomic Backfill Run + Lock creation.
 * - Uses `tx.create()` so duplicate runIds fail atomically.
 * - Rejects creation in ROLLBACK mode.
 * - Initializes fencingToken = 1, counters, and stateHistory internally.
 * - Writes RUN_STARTED + RUN_LOCK_ACQUIRED inside the same transaction.
 */
export async function createBackfillRunInTransaction(
  db: Firestore,
  input: CreateBackfillRunInput
): Promise<CreateBackfillRunResult> {
  assertEmulatorOnly(input.projectId);
  assertValidRunId(input.runId);
  assertValidOwnerId(input.ownerId);

  if ((input.mode as string | undefined) === 'ROLLBACK') {
    throw new RunLockError(
      'ROLLBACK_CREATION_FORBIDDEN',
      'Cannot create a new run directly in ROLLBACK mode.'
    );
  }

  if (typeof input.manifestHash !== 'string' || input.manifestHash.trim().length < 8) {
    throw new RunLockError('INVALID_INPUT', 'manifestHash is required.');
  }
  if (typeof input.snapshotId !== 'string' || input.snapshotId.trim().length < 3) {
    throw new RunLockError('INVALID_INPUT', 'snapshotId is required.');
  }
  if (!Array.isArray(input.eligibleEntries)) {
    throw new RunLockError('INVALID_INPUT', 'eligibleEntries must be an array.');
  }

  assertActorForMode(input.actor, 'BACKFILL', false);

  const policy = resolveTimingPolicy(input.timingPolicy);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);

  const validatedEntries = input.eligibleEntries.map((entry) => ({ ...entry }));
  const lock: RunLockRecord = {
    status: 'ACTIVE',
    mode: 'BACKFILL',
    ownerId: input.ownerId,
    actorId: input.actor.actorId,
    actorRole: input.actor.role,
    fencingToken: 1,
    acquiredAtMs: nowMs,
    renewedAtMs: nowMs,
    leaseExpiresAtMs: nowMs + policy.leaseTtlMs,
    heartbeatCount: 0,
  };

  try {
    await db.runTransaction(async (tx) => {
      const existingSnap = await tx.get(runRef);
      if (existingSnap.exists) {
        throw new RunLockError(
          'RUN_ALREADY_EXISTS',
          `Backfill run "${input.runId}" already exists.`
        );
      }

      const newRun: ManagedBackfillRunDoc = {
        runId: input.runId,
        manifestHash: input.manifestHash,
        snapshotId: input.snapshotId,
        status: 'RUNNING',
        fencingToken: 1,
        lock,
        retiredOwnerIds: [],
        actorId: input.actor.actorId,
        actorRole: input.actor.role,
        totalEligible: validatedEntries.length,
        appliedCount: 0,
        skippedIdempotentCount: 0,
        conflictCount: 0,
        failedCount: 0,
        processedOrgIds: [],
        eligibleEntries: validatedEntries,
        stateHistory: [
          {
            fromStatus: 'NONE',
            toStatus: 'RUNNING',
            reason: 'INITIAL_EXECUTION_WITH_LOCK',
            actorId: input.actor.actorId,
            actorRole: input.actor.role,
            ownerId: input.ownerId,
            fencingToken: 1,
            timestampIso: nowIso,
          },
        ],
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };

      if (input.beforeCommitHook) {
        await input.beforeCommitHook(tx);
      }

      tx.create(runRef, newRun);

      appendLockAuditInTx(db, tx, {
        runId: input.runId,
        eventType: 'RUN_STARTED',
        actor: input.actor,
        ownerId: input.ownerId,
        mode: 'BACKFILL',
        fencingToken: 1,
        manifestHash: input.manifestHash,
        outcome: 'RUNNING',
        nowMs,
        details: { snapshotId: input.snapshotId, totalEligible: validatedEntries.length },
      });

      appendLockAuditInTx(db, tx, {
        runId: input.runId,
        eventType: 'RUN_LOCK_ACQUIRED',
        actor: input.actor,
        ownerId: input.ownerId,
        mode: 'BACKFILL',
        fencingToken: 1,
        manifestHash: input.manifestHash,
        outcome: 'LOCK_ACQUIRED',
        nowMs,
        details: { leaseExpiresAtMs: lock.leaseExpiresAtMs },
      });
    });
  } catch (err) {
    if (err instanceof RunLockError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ALREADY_EXISTS') || msg.includes('already exists')) {
      throw new RunLockError('RUN_ALREADY_EXISTS', `Backfill run "${input.runId}" already exists.`);
    }
    throw err;
  }

  return {
    runId: input.runId,
    status: 'RUNNING',
    fencingToken: 1,
    lock,
  };
}

/**
 * Section 1, 4, 5, 7: Atomic State Transition + Lock Acquisition / Takeover / Idempotent Retry.
 */
export async function acquireRunLockInTransaction(
  db: Firestore,
  input: AcquireLockInput
): Promise<AcquireLockResult> {
  assertEmulatorOnly(input.projectId);
  assertValidRunId(input.runId);
  assertValidOwnerId(input.ownerId);
  assertActorForMode(input.actor, input.mode, true);

  const policy = resolveTimingPolicy(input.timingPolicy);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);
  const matrix = STATE_ACQUISITION_MATRIX[input.mode];

  return db.runTransaction<AcquireLockResult>(async (tx) => {
    const snap = await tx.get(runRef);
    if (!snap.exists) {
      throw new RunLockError('RUN_NOT_FOUND', `Run "${input.runId}" does not exist.`);
    }

    const run = snap.data() as ManagedBackfillRunDoc;
    const { fencingToken: currentToken, lock: currentLock } = assertLockCounterConsistency(run);
    const retiredOwners = new Set<string>(run.retiredOwnerIds ?? []);

    if (matrix.rejectedStatuses.has(run.status) || !matrix.allowedExistingStatuses.has(run.status)) {
      throw new RunLockError(
        FINAL_RUN_STATUSES.has(run.status) ? 'FINAL_RUN_STATE' : 'INVALID_RUN_STATE',
        `Cannot acquire "${input.mode}" lock when run status is "${run.status}".`
      );
    }

    if (run.status === 'ROLLING_BACK' && input.mode === 'ROLLBACK' && currentLock.mode !== 'ROLLBACK') {
      throw new RunLockError(
        'MODE_MISMATCH',
        `Cannot resume ROLLING_BACK because existing lock mode is "${currentLock.mode}", expected "ROLLBACK".`
      );
    }

    const isSameOwner = currentLock.ownerId === input.ownerId;
    const isActiveLease = currentLock.status === 'ACTIVE';
    const isExpired = nowMs >= currentLock.leaseExpiresAtMs;

    // Never allow reusing a retired ownerId (post-release, post-takeover, or post-expiry)
    if (retiredOwners.has(input.ownerId) || (isSameOwner && isActiveLease && isExpired)) {
      throw new RunLockError(
        'OWNER_ID_REUSE_FORBIDDEN',
        `ownerId "${input.ownerId}" cannot be reused after lease release, takeover, or expiration.`
      );
    }
    if (isSameOwner && currentLock.status === 'RELEASED') {
      throw new RunLockError(
        'OWNER_ID_REUSE_FORBIDDEN',
        `ownerId "${input.ownerId}" was already used and released; mint a fresh ownerId.`
      );
    }

    // Case 1: Idempotent retry by the exact same active owner prior to lease expiration
    if (isActiveLease && isSameOwner) {
      if (currentLock.actorId !== input.actor.actorId) {
        throw new RunLockError(
          'ACTOR_MISMATCH',
          'Retry actorId does not match current lock actorId.'
        );
      }
      if (currentLock.mode !== input.mode) {
        throw new RunLockError('MODE_MISMATCH', 'Retry mode does not match current lock mode.');
      }
      if (input.expectedFencingToken === undefined) {
        throw new RunLockError(
          'FENCING_TOKEN_REQUIRED',
          'Idempotent retry must supply expectedFencingToken.'
        );
      }
      if (input.expectedFencingToken !== currentToken) {
        throw new RunLockError(
          'FENCING_TOKEN_MISMATCH',
          `Expected fencingToken ${input.expectedFencingToken} does not match active token ${currentToken}.`
        );
      }
      if (nowMs >= currentLock.leaseExpiresAtMs - policy.safetyMarginMs) {
        throw new RunLockError(
          'LEASE_IN_SAFETY_MARGIN',
          'Cannot accept idempotent lock retry inside the pre-expiry safety margin.'
        );
      }

      // Idempotent retry: return existing active lock without duplicating RUN_LOCK_ACQUIRED audit event
      return {
        runId: input.runId,
        status: run.status,
        fencingToken: currentToken,
        lock: currentLock,
        outcome: 'IDEMPOTENT_RETRY',
      };
    }

    // Case 2: Another owner currently holds an ACTIVE lock
    if (isActiveLease && !isSameOwner) {
      if (!isExpired) {
        throw new RunLockError(
          'LOCK_HELD_BY_OTHER_OWNER',
          `Active "${currentLock.mode}" lock is held by "${currentLock.ownerId}" until ${currentLock.leaseExpiresAtMs}.`
        );
      }
      if (nowMs < currentLock.leaseExpiresAtMs + policy.safetyMarginMs) {
        throw new RunLockError(
          'TAKEOVER_IN_SAFETY_MARGIN',
          `Previous lease expired at ${currentLock.leaseExpiresAtMs}, but safety margin lasts until ${currentLock.leaseExpiresAtMs + policy.safetyMarginMs}.`
        );
      }
    }

    const nextToken = currentToken + 1;
    const isTakeover = isActiveLease && !isSameOwner;
    const nextStatus = matrix.targetStatus;

    if (currentLock.ownerId && currentLock.ownerId !== input.ownerId) {
      retiredOwners.add(currentLock.ownerId);
    }

    const nextLock: RunLockRecord = {
      status: 'ACTIVE',
      mode: input.mode,
      ownerId: input.ownerId,
      actorId: input.actor.actorId,
      actorRole: input.actor.role,
      fencingToken: nextToken,
      acquiredAtMs: nowMs,
      renewedAtMs: nowMs,
      leaseExpiresAtMs: nowMs + policy.leaseTtlMs,
      heartbeatCount: 0,
    };

    const nextTransition: ManagedRunStateTransition = {
      fromStatus: run.status,
      toStatus: nextStatus,
      reason: isTakeover ? 'LEASE_TAKEOVER' : `LOCK_ACQUIRED_FOR_${input.mode}`,
      actorId: input.actor.actorId,
      actorRole: input.actor.role,
      ownerId: input.ownerId,
      fencingToken: nextToken,
      timestampIso: nowIso,
    };

    if (input.beforeCommitHook) {
      await input.beforeCommitHook(tx);
    }

    tx.update(runRef, {
      status: nextStatus,
      fencingToken: nextToken,
      lock: nextLock,
      retiredOwnerIds: Array.from(retiredOwners),
      stateHistory: [...(run.stateHistory ?? []), nextTransition],
      updatedAtIso: nowIso,
    });

    if (input.mode === 'ROLLBACK' && run.status !== 'ROLLING_BACK') {
      appendLockAuditInTx(db, tx, {
        runId: input.runId,
        eventType: 'ROLLBACK_STARTED',
        actor: input.actor,
        ownerId: input.ownerId,
        mode: input.mode,
        fencingToken: nextToken,
        manifestHash: run.manifestHash,
        outcome: nextStatus,
        nowMs,
        details: { previousStatus: run.status },
      });
    }

    appendLockAuditInTx(db, tx, {
      runId: input.runId,
      eventType: isTakeover ? 'RUN_LOCK_TAKEN_OVER' : 'RUN_LOCK_ACQUIRED',
      actor: input.actor,
      ownerId: input.ownerId,
      mode: input.mode,
      fencingToken: nextToken,
      manifestHash: run.manifestHash,
      outcome: isTakeover ? 'TAKEN_OVER' : 'ACQUIRED',
      nowMs,
      details: isTakeover
        ? {
            previousOwnerId: currentLock.ownerId,
            previousFencingToken: currentToken,
            newOwnerId: input.ownerId,
            newFencingToken: nextToken,
            leaseExpiresAtMs: nextLock.leaseExpiresAtMs,
          }
        : {
            previousStatus: run.status,
            newStatus: nextStatus,
            leaseExpiresAtMs: nextLock.leaseExpiresAtMs,
          },
    });

    return {
      runId: input.runId,
      status: nextStatus,
      fencingToken: nextToken,
      lock: nextLock,
      outcome: isTakeover ? 'TAKEN_OVER' : 'ACQUIRED',
    };
  });
}

/**
 * Section 3: In-transaction validation ONLY (standalone validate() is intentionally absent).
 * Must be invoked inside the exact Firestore Transaction performing protected writes
 * to `organizations`, `backfillRuns`, `backfillRuns/{runId}/items`, or audit logs.
 */
export async function validateInTransaction(
  tx: Transaction,
  db: Firestore,
  input: ValidateInTransactionInput
): Promise<ValidatedTransactionContext> {
  assertValidRunId(input.runId);
  assertValidOwnerId(input.ownerId);
  assertActorForMode(input.actor, input.mode, false);

  const policy = resolveTimingPolicy(input.timingPolicy);
  const nowMs = input.nowMs ?? Date.now();
  const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);

  const snap = await tx.get(runRef);
  if (!snap.exists) {
    throw new RunLockError('RUN_NOT_FOUND', `Run "${input.runId}" does not exist.`);
  }

  const run = snap.data() as ManagedBackfillRunDoc;
  const { fencingToken, lock } = assertLockCounterConsistency(run);

  const expectedStatus: ManagedRunStatus = input.mode === 'BACKFILL' ? 'RUNNING' : 'ROLLING_BACK';
  if (FINAL_RUN_STATUSES.has(run.status)) {
    throw new RunLockError('FINAL_RUN_STATE', `Run "${input.runId}" is already in final state "${run.status}".`);
  }
  if (run.status !== expectedStatus) {
    throw new RunLockError(
      'INVALID_RUN_STATE',
      `Run status "${run.status}" does not match expected status "${expectedStatus}" for mode "${input.mode}".`
    );
  }

  if (lock.status !== 'ACTIVE') {
    throw new RunLockError('LOCK_NOT_ACTIVE', 'Run lock is not active.');
  }
  if (lock.mode !== input.mode) {
    throw new RunLockError('MODE_MISMATCH', `Lock mode "${lock.mode}" != "${input.mode}".`);
  }
  if (lock.ownerId !== input.ownerId) {
    throw new RunLockError(
      'OWNER_MISMATCH',
      `Stale owner "${input.ownerId}" blocked; current owner is "${lock.ownerId}".`
    );
  }
  if (lock.actorId !== input.actor.actorId) {
    throw new RunLockError(
      'ACTOR_MISMATCH',
      `Actor "${input.actor.actorId}" does not match lock actor "${lock.actorId}".`
    );
  }
  if (fencingToken !== input.expectedFencingToken) {
    throw new RunLockError(
      'FENCING_TOKEN_MISMATCH',
      `Stale fencingToken ${input.expectedFencingToken} blocked; current token is ${fencingToken}.`
    );
  }

  if (nowMs >= lock.leaseExpiresAtMs) {
    throw new RunLockError(
      'LEASE_EXPIRED',
      `Lease expired at ${lock.leaseExpiresAtMs} (now=${nowMs}).`
    );
  }
  if (nowMs >= lock.leaseExpiresAtMs - policy.safetyMarginMs) {
    throw new RunLockError(
      'LEASE_IN_SAFETY_MARGIN',
      `Operation rejected within pre-expiry safety margin (${policy.safetyMarginMs} ms before ${lock.leaseExpiresAtMs}).`
    );
  }

  return {
    runRef,
    runData: run,
    lock,
    fencingToken,
    nowMs,
  };
}

/**
 * Section 5 & 6: Conditional Lease Renewal bound to ownerId, actorId, fencingToken, mode, and active status.
 */
export async function renewRunLockInTransaction(
  db: Firestore,
  input: RenewLockInput
): Promise<RunLockRecord> {
  assertEmulatorOnly(input.projectId);
  assertValidRunId(input.runId);
  assertValidOwnerId(input.ownerId);
  assertActorForMode(input.actor, input.mode, false);

  const policy = resolveTimingPolicy(input.timingPolicy);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);

  return db.runTransaction<RunLockRecord>(async (tx) => {
    const snap = await tx.get(runRef);
    if (!snap.exists) {
      throw new RunLockError('RUN_NOT_FOUND', `Run "${input.runId}" does not exist.`);
    }

    const run = snap.data() as ManagedBackfillRunDoc;
    const { fencingToken, lock } = assertLockCounterConsistency(run);

    if (FINAL_RUN_STATUSES.has(run.status)) {
      throw new RunLockError(
        'FINAL_RUN_STATE',
        `Cannot renew lock after run transitioned to final state "${run.status}".`
      );
    }
    const expectedStatus: ManagedRunStatus = input.mode === 'BACKFILL' ? 'RUNNING' : 'ROLLING_BACK';
    if (run.status !== expectedStatus) {
      throw new RunLockError(
        'INVALID_RUN_STATE',
        `Cannot renew "${input.mode}" lock while run status is "${run.status}".`
      );
    }

    if (lock.status !== 'ACTIVE') {
      throw new RunLockError('LOCK_NOT_ACTIVE', 'Cannot renew a released lock.');
    }
    if (lock.ownerId !== input.ownerId) {
      throw new RunLockError('OWNER_MISMATCH', 'Cannot renew lock owned by another worker.');
    }
    if (lock.actorId !== input.actor.actorId) {
      throw new RunLockError('ACTOR_MISMATCH', 'Cannot renew lock with a mismatched actorId.');
    }
    if (lock.mode !== input.mode) {
      throw new RunLockError('MODE_MISMATCH', 'Cannot renew lock with mismatched mode.');
    }
    if (fencingToken !== input.fencingToken) {
      throw new RunLockError('FENCING_TOKEN_MISMATCH', 'Cannot renew lock with stale fencingToken.');
    }

    if (nowMs >= lock.leaseExpiresAtMs) {
      throw new RunLockError('LEASE_EXPIRED', `Lease expired at ${lock.leaseExpiresAtMs}.`);
    }
    if (nowMs >= lock.leaseExpiresAtMs - policy.safetyMarginMs) {
      throw new RunLockError(
        'LEASE_IN_SAFETY_MARGIN',
        `Renewal rejected inside safety margin (${policy.safetyMarginMs} ms before expiry).`
      );
    }

    const renewedLock: RunLockRecord = {
      ...lock,
      renewedAtMs: nowMs,
      leaseExpiresAtMs: nowMs + policy.leaseTtlMs,
      heartbeatCount: lock.heartbeatCount + 1,
    };

    tx.update(runRef, {
      lock: renewedLock,
      updatedAtIso: nowIso,
    });

    appendLockAuditInTx(db, tx, {
      runId: input.runId,
      eventType: 'RUN_LOCK_RENEWED',
      actor: input.actor,
      ownerId: input.ownerId,
      mode: input.mode,
      fencingToken,
      manifestHash: run.manifestHash,
      outcome: 'RENEWED',
      nowMs,
      details: {
        leaseExpiresAtMs: renewedLock.leaseExpiresAtMs,
        heartbeatCount: renewedLock.heartbeatCount,
      },
    });

    return renewedLock;
  });
}

/**
 * Section 6 & 7: Conditional Lock Release & Atomic Finalization.
 * Preserves `run.fencingToken` (never resets to 0) and marks `ownerId` as retired.
 * Idempotent on duplicate final release without duplicating audit events.
 */
export async function releaseRunLockInTransaction(
  db: Firestore,
  input: ReleaseLockInput
): Promise<ReleaseLockResult> {
  assertEmulatorOnly(input.projectId);
  assertValidRunId(input.runId);
  assertValidOwnerId(input.ownerId);
  assertActorForMode(input.actor, input.mode, false);

  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const runRef = db.collection(RUNS_COLLECTION).doc(input.runId);

  return db.runTransaction<ReleaseLockResult>(async (tx) => {
    const snap = await tx.get(runRef);
    if (!snap.exists) {
      throw new RunLockError('RUN_NOT_FOUND', `Run "${input.runId}" does not exist.`);
    }

    const run = snap.data() as ManagedBackfillRunDoc;
    const { fencingToken, lock } = assertLockCounterConsistency(run);

    if (lock.ownerId !== input.ownerId) {
      throw new RunLockError('OWNER_MISMATCH', 'Cannot release lock owned by another worker.');
    }
    if (lock.actorId !== input.actor.actorId) {
      throw new RunLockError('ACTOR_MISMATCH', 'Cannot release lock with a mismatched actorId.');
    }
    if (lock.mode !== input.mode) {
      throw new RunLockError('MODE_MISMATCH', 'Cannot release lock with mismatched mode.');
    }
    if (fencingToken !== input.fencingToken) {
      throw new RunLockError('FENCING_TOKEN_MISMATCH', 'Cannot release lock with stale fencingToken.');
    }

    const targetStatus: ManagedRunStatus =
      input.nextStatus ?? (input.mode === 'BACKFILL' ? 'COMPLETED' : 'ROLLBACK_COMPLETED');

    // Idempotent finalization/release: avoid duplicate RUN_LOCK_RELEASED & final events
    if (lock.status === 'RELEASED') {
      if (run.status === targetStatus || FINAL_RUN_STATUSES.has(run.status)) {
        return {
          runId: input.runId,
          status: run.status,
          fencingToken,
          lock,
          idempotentNoOp: true,
        };
      }
      throw new RunLockError('LOCK_NOT_ACTIVE', 'Lock is already released.');
    }

    const releasedLock: RunLockRecord = {
      ...lock,
      status: 'RELEASED',
      releasedAtMs: nowMs,
    };

    const retiredSet = new Set<string>(run.retiredOwnerIds ?? []);
    retiredSet.add(input.ownerId);

    const transition: ManagedRunStateTransition = {
      fromStatus: run.status,
      toStatus: targetStatus,
      reason: input.reason ?? `LOCK_RELEASED_${targetStatus}`,
      actorId: input.actor.actorId,
      actorRole: input.actor.role,
      ownerId: input.ownerId,
      fencingToken,
      timestampIso: nowIso,
    };

    tx.update(runRef, {
      status: targetStatus,
      fencingToken, // Never reset to 0
      lock: releasedLock,
      retiredOwnerIds: Array.from(retiredSet),
      stateHistory: [...(run.stateHistory ?? []), transition],
      updatedAtIso: nowIso,
    });

    if (targetStatus === 'COMPLETED' || targetStatus === 'ROLLBACK_COMPLETED') {
      appendLockAuditInTx(db, tx, {
        runId: input.runId,
        eventType: targetStatus === 'COMPLETED' ? 'RUN_COMPLETED' : 'ROLLBACK_COMPLETED',
        actor: input.actor,
        ownerId: input.ownerId,
        mode: input.mode,
        fencingToken,
        manifestHash: run.manifestHash,
        outcome: targetStatus,
        nowMs,
        details: { reason: input.reason ?? 'FINALIZED' },
      });
    }

    appendLockAuditInTx(db, tx, {
      runId: input.runId,
      eventType: 'RUN_LOCK_RELEASED',
      actor: input.actor,
      ownerId: input.ownerId,
      mode: input.mode,
      fencingToken,
      manifestHash: run.manifestHash,
      outcome: targetStatus,
      nowMs,
      details: { releasedAtMs: nowMs, preservedFencingToken: fencingToken },
    });

    return {
      runId: input.runId,
      status: targetStatus,
      fencingToken,
      lock: releasedLock,
      idempotentNoOp: false,
    };
  });
}
