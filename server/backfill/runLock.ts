import { randomUUID } from 'node:crypto';
import {
  Timestamp,
  type Firestore,
  type Transaction,
  type DocumentReference,
} from 'firebase-admin/firestore';
import { appendAuditEventInTx } from './auditLog';
import { assertEmulatorOnly, ALLOWED_EMULATOR_PROJECT_ID } from './emulatorGuard';
import { assertAuthorized } from './iam';
import type {
  BackfillActor,
  BackfillRunLock,
  BackfillRunRecord,
  RunLockMode,
} from './types';

export const DEFAULT_RUN_LOCK_LEASE_MS = 60_000;
export const MIN_RUN_LOCK_LEASE_MS = 10_000;
export const MAX_RUN_LOCK_LEASE_MS = 300_000;
export const DEFAULT_RUN_LOCK_SAFETY_MARGIN_MS = 5_000;

export class BackfillRunLockError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackfillRunLockError';
    this.code = code;
  }
}

export interface RunLockRequest {
  runId: string;
  ownerId: string;
  mode: RunLockMode;
  fencingToken?: number;
}

export interface RunLockServiceOptions {
  projectId?: string;
  leaseDurationMs?: number;
  safetyMarginMs?: number;
  /** Dependency injection for deterministic Emulator tests; omit in normal service construction. */
  clock?: () => number;
}

export interface BackfillRunLockService {
  acquire(actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  acquireInTransaction(tx: Transaction, actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  renew(actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  renewInTransaction(tx: Transaction, actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  validate(actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  validateInTransaction(tx: Transaction, actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  release(actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
  releaseInTransaction(tx: Transaction, actor: BackfillActor, request: RunLockRequest): Promise<BackfillRunLock>;
}

function capabilityFor(mode: RunLockMode): 'migration:execute' | 'rollback:execute' {
  return mode === 'BACKFILL' ? 'migration:execute' : 'rollback:execute';
}

function assertRequest(request: RunLockRequest): void {
  if (
    !request ||
    typeof request.runId !== 'string' ||
    request.runId.trim().length === 0 ||
    request.runId.includes('/') ||
    request.runId.length > 200
  ) {
    throw new BackfillRunLockError('INVALID_RUN_ID', 'A valid Firestore runId is required.');
  }
  if (
    typeof request.ownerId !== 'string' ||
    request.ownerId.trim().length < 16 ||
    request.ownerId.length > 128
  ) {
    throw new BackfillRunLockError('INVALID_OWNER_ID', 'ownerId must be a unique opaque identifier of at least 16 characters.');
  }
  if (request.mode !== 'BACKFILL' && request.mode !== 'ROLLBACK') {
    throw new BackfillRunLockError('INVALID_LOCK_MODE', 'Lock mode must be BACKFILL or ROLLBACK.');
  }
  if (
    request.fencingToken !== undefined &&
    (!Number.isSafeInteger(request.fencingToken) || request.fencingToken < 1)
  ) {
    throw new BackfillRunLockError('INVALID_FENCING_TOKEN', 'fencingToken must be a positive safe integer.');
  }
}

function timestampMillis(value: unknown): number | null {
  if (
    value !== null &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ) {
    const millis = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(millis) ? millis : null;
  }
  return null;
}

function assertValidRunLock(run: BackfillRunRecord, lock: BackfillRunLock): void {
  const lockExpiry = timestampMillis(lock.leaseExpiresAt);
  const acquiredAt = timestampMillis(lock.acquiredAt);
  const heartbeatAt = timestampMillis(lock.heartbeatAt);
  const validStatus = lock.status === 'ACTIVE' || lock.status === 'EXPIRED' || lock.status === 'RELEASED';
  const validMode = lock.mode === 'BACKFILL' || lock.mode === 'ROLLBACK';

  if (
    typeof lock.ownerId !== 'string' ||
    lock.ownerId.trim().length < 16 ||
    typeof lock.actorId !== 'string' ||
    lock.actorId.trim().length < 3 ||
    !Number.isSafeInteger(lock.fencingToken) ||
    lock.fencingToken < 1 ||
    !validStatus ||
    !validMode ||
    lockExpiry === null ||
    acquiredAt === null ||
    heartbeatAt === null ||
    (run.fencingToken !== undefined && run.fencingToken !== lock.fencingToken)
  ) {
    throw new BackfillRunLockError(
      'LOCK_STATE_CORRUPT',
      'The persisted run lock is inconsistent or malformed; acquisition is denied closed.'
    );
  }
}

function assertClock(clock: () => number): number {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new BackfillRunLockError('INVALID_CLOCK', 'The lock clock must return a non-negative safe integer timestamp.');
  }
  return now;
}

export function createRunLockOwnerId(): string {
  return randomUUID();
}

export function createRunLockService(
  db: Firestore,
  options: RunLockServiceOptions = {}
): BackfillRunLockService {
  const projectId = options.projectId ?? ALLOWED_EMULATOR_PROJECT_ID;
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_RUN_LOCK_LEASE_MS;
  const safetyMarginMs = options.safetyMarginMs ?? DEFAULT_RUN_LOCK_SAFETY_MARGIN_MS;
  const clock = options.clock ?? Date.now;

  if (
    !Number.isSafeInteger(leaseDurationMs) ||
    leaseDurationMs < MIN_RUN_LOCK_LEASE_MS ||
    leaseDurationMs > MAX_RUN_LOCK_LEASE_MS
  ) {
    throw new BackfillRunLockError(
      'INVALID_LEASE_DURATION',
      `leaseDurationMs must be between ${MIN_RUN_LOCK_LEASE_MS} and ${MAX_RUN_LOCK_LEASE_MS}.`
    );
  }
  if (
    !Number.isSafeInteger(safetyMarginMs) ||
    safetyMarginMs < 0 ||
    safetyMarginMs >= leaseDurationMs
  ) {
    throw new BackfillRunLockError(
      'INVALID_SAFETY_MARGIN',
      'safetyMarginMs must be non-negative and smaller than the configured lease duration.'
    );
  }

  const guard = (): void => {
    assertEmulatorOnly(projectId, db);
  };

  const authorize = (actor: BackfillActor, request: RunLockRequest): BackfillActor => {
    assertRequest(request);
    return assertAuthorized(actor, capabilityFor(request.mode));
  };

  const getRun = async (
    tx: Transaction,
    request: RunLockRequest
  ): Promise<{ runRef: DocumentReference; run: BackfillRunRecord }> => {
    const runRef = db.collection('backfillRuns').doc(request.runId);
    const snap = await tx.get(runRef);
    if (!snap.exists) {
      throw new BackfillRunLockError('RUN_NOT_FOUND', `Backfill run "${request.runId}" does not exist.`);
    }
    const run = snap.data() as BackfillRunRecord;
    if (typeof run.manifestHash !== 'string' || run.manifestHash.trim().length === 0) {
      throw new BackfillRunLockError('RUN_MANIFEST_INVALID', 'A non-empty manifestHash is required for lock lifecycle audit.');
    }
    return { runRef, run };
  };

  const assertCredential = (
    actor: BackfillActor,
    request: RunLockRequest,
    lock: BackfillRunLock
  ): void => {
    if (request.fencingToken !== lock.fencingToken) {
      throw new BackfillRunLockError('LOCK_STALE_FENCE', 'The supplied fencingToken is stale or does not match the current lock.');
    }
    if (request.ownerId !== lock.ownerId) {
      throw new BackfillRunLockError('LOCK_OWNER_MISMATCH', 'The supplied ownerId does not own the current run lock.');
    }
    if (request.mode !== lock.mode) {
      throw new BackfillRunLockError('LOCK_MODE_MISMATCH', 'The current run lock belongs to a different execution mode.');
    }
    if (actor.actorId !== lock.actorId) {
      throw new BackfillRunLockError('LOCK_ACTOR_MISMATCH', 'The verified actor does not match the actor that acquired this lock.');
    }
  };

  const assertActiveLease = (lock: BackfillRunLock, now: number, marginMs: number): void => {
    const expiresAt = timestampMillis(lock.leaseExpiresAt);
    if (lock.status !== 'ACTIVE' || expiresAt === null || expiresAt <= now + marginMs) {
      throw new BackfillRunLockError(
        'LOCK_LEASE_EXPIRED',
        'The lease is expired or inside its safety margin; this worker must not perform protected writes.'
      );
    }
  };

  const acquireInTransaction = async (
    tx: Transaction,
    actor: BackfillActor,
    request: RunLockRequest
  ): Promise<BackfillRunLock> => {
    guard();
    const trustedActor = authorize(actor, request);
    const now = assertClock(clock);
    const { runRef, run } = await getRun(tx, request);
    const previous = run.lock;

    if (previous) {
      assertValidRunLock(run, previous);
      const previousExpiry = timestampMillis(previous.leaseExpiresAt)!;
      const activeWithinSafetyWindow =
        previous.status === 'ACTIVE' && previousExpiry > now + safetyMarginMs;

      if (activeWithinSafetyWindow) {
        if (
          previous.ownerId === request.ownerId &&
          previous.actorId === trustedActor.actorId &&
          previous.mode === request.mode
        ) {
          // Idempotent retry after an uncertain response: return the existing grant without
          // extending the lease, changing the token, or appending another audit event.
          return previous;
        }
        throw new BackfillRunLockError(
          'LOCK_HELD',
          'Another worker currently owns a valid run lock; concurrent execution is denied.'
        );
      }
      if (previous.ownerId === request.ownerId) {
        throw new BackfillRunLockError(
          'LOCK_OWNER_REUSE',
          'A new execution attempt must use a fresh ownerId after expiry or release.'
        );
      }
    } else if (run.fencingToken !== undefined && run.fencingToken !== 0) {
      throw new BackfillRunLockError(
        'LOCK_STATE_CORRUPT',
        'A fencing counter exists without its lock record; acquisition is denied closed.'
      );
    }

    const currentCounter = run.fencingToken ?? previous?.fencingToken ?? 0;
    if (!Number.isSafeInteger(currentCounter) || currentCounter < 0 || currentCounter >= Number.MAX_SAFE_INTEGER) {
      throw new BackfillRunLockError('FENCING_TOKEN_EXHAUSTED', 'The run fencing counter is invalid or exhausted.');
    }

    const fencingToken = currentCounter + 1;
    const acquiredAt = Timestamp.fromMillis(now);
    const lock: BackfillRunLock = {
      ownerId: request.ownerId,
      actorId: trustedActor.actorId,
      mode: request.mode,
      status: 'ACTIVE',
      fencingToken,
      acquiredAt,
      heartbeatAt: acquiredAt,
      leaseExpiresAt: Timestamp.fromMillis(now + leaseDurationMs),
    };

    tx.update(runRef, {
      fencingToken,
      lock,
    });

    const takeover = Boolean(
      previous &&
      (previous.status === 'RELEASED' ||
        previous.status === 'EXPIRED' ||
        (previous.status === 'ACTIVE' && previousExpiryIsUnsafe(previous, now, safetyMarginMs)))
    );
    appendAuditEventInTx(db, tx, {
      runId: request.runId,
      eventType: takeover ? 'RUN_LOCK_TAKEN_OVER' : 'RUN_LOCK_ACQUIRED',
      actorId: trustedActor.actorId,
      actorRole: trustedActor.role,
      manifestHash: run.manifestHash,
      outcome: takeover ? 'TAKEN_OVER' : 'ACQUIRED',
      details: {
        ownerId: lock.ownerId,
        mode: lock.mode,
        fencingToken,
        leaseExpiresAtMs: now + leaseDurationMs,
        previousOwnerId: previous?.ownerId,
        previousFencingToken: previous?.fencingToken,
        takeoverReason: previous?.status === 'RELEASED' ? 'PREVIOUS_LOCK_RELEASED' : 'PREVIOUS_LEASE_UNSAFE_OR_EXPIRED',
      },
    });
    return lock;
  };

  const renewInTransaction = async (
    tx: Transaction,
    actor: BackfillActor,
    request: RunLockRequest
  ): Promise<BackfillRunLock> => {
    guard();
    const trustedActor = authorize(actor, request);
    const now = assertClock(clock);
    const { runRef, run } = await getRun(tx, request);
    if (!run.lock) {
      throw new BackfillRunLockError('LOCK_NOT_ACTIVE', 'No run lock is currently recorded.');
    }
    assertValidRunLock(run, run.lock);
    assertCredential(trustedActor, request, run.lock);
    const expiry = timestampMillis(run.lock.leaseExpiresAt)!;
    if (run.lock.status !== 'ACTIVE' || expiry <= now) {
      throw new BackfillRunLockError('LOCK_LEASE_EXPIRED', 'An expired or released lease cannot be renewed.');
    }

    const renewed: BackfillRunLock = {
      ...run.lock,
      heartbeatAt: Timestamp.fromMillis(now),
      leaseExpiresAt: Timestamp.fromMillis(now + leaseDurationMs),
    };
    tx.update(runRef, { lock: renewed });
    appendAuditEventInTx(db, tx, {
      runId: request.runId,
      eventType: 'RUN_LOCK_RENEWED',
      actorId: trustedActor.actorId,
      actorRole: trustedActor.role,
      manifestHash: run.manifestHash,
      outcome: 'RENEWED',
      details: {
        ownerId: renewed.ownerId,
        mode: renewed.mode,
        fencingToken: renewed.fencingToken,
        leaseExpiresAtMs: now + leaseDurationMs,
      },
    });
    return renewed;
  };

  const validateInTransaction = async (
    tx: Transaction,
    actor: BackfillActor,
    request: RunLockRequest
  ): Promise<BackfillRunLock> => {
    guard();
    const trustedActor = authorize(actor, request);
    const { run } = await getRun(tx, request);
    if (!run.lock) {
      throw new BackfillRunLockError('LOCK_NOT_ACTIVE', 'No run lock is currently recorded.');
    }
    assertValidRunLock(run, run.lock);
    assertCredential(trustedActor, request, run.lock);
    assertActiveLease(run.lock, assertClock(clock), safetyMarginMs);
    return run.lock;
  };

  const releaseInTransaction = async (
    tx: Transaction,
    actor: BackfillActor,
    request: RunLockRequest
  ): Promise<BackfillRunLock> => {
    guard();
    const trustedActor = authorize(actor, request);
    const now = assertClock(clock);
    const { runRef, run } = await getRun(tx, request);
    if (!run.lock) {
      throw new BackfillRunLockError('LOCK_NOT_ACTIVE', 'No run lock is currently recorded.');
    }
    assertValidRunLock(run, run.lock);
    assertCredential(trustedActor, request, run.lock);
    const expiry = timestampMillis(run.lock.leaseExpiresAt)!;
    if (run.lock.status !== 'ACTIVE' || expiry <= now) {
      throw new BackfillRunLockError('LOCK_LEASE_EXPIRED', 'An expired or released lease cannot be released by this worker.');
    }

    const released: BackfillRunLock = {
      ...run.lock,
      status: 'RELEASED',
      heartbeatAt: Timestamp.fromMillis(now),
      releasedAt: Timestamp.fromMillis(now),
    };
    tx.update(runRef, { lock: released });
    appendAuditEventInTx(db, tx, {
      runId: request.runId,
      eventType: 'RUN_LOCK_RELEASED',
      actorId: trustedActor.actorId,
      actorRole: trustedActor.role,
      manifestHash: run.manifestHash,
      outcome: 'RELEASED',
      details: {
        ownerId: released.ownerId,
        mode: released.mode,
        fencingToken: released.fencingToken,
      },
    });
    return released;
  };

  return {
    acquire: async (actor, request) => {
      guard();
      return db.runTransaction((tx) => acquireInTransaction(tx, actor, request));
    },
    acquireInTransaction,
    renew: async (actor, request) => {
      guard();
      return db.runTransaction((tx) => renewInTransaction(tx, actor, request));
    },
    renewInTransaction,
    validate: async (actor, request) => {
      guard();
      return db.runTransaction((tx) => validateInTransaction(tx, actor, request));
    },
    validateInTransaction,
    release: async (actor, request) => {
      guard();
      return db.runTransaction((tx) => releaseInTransaction(tx, actor, request));
    },
    releaseInTransaction,
  };
}

function previousExpiryIsUnsafe(
  lock: BackfillRunLock,
  now: number,
  safetyMarginMs: number
): boolean {
  const expiry = timestampMillis(lock.leaseExpiresAt);
  return expiry === null || expiry <= now + safetyMarginMs;
}
