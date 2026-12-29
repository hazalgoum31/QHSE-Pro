import { randomUUID } from 'node:crypto';
import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { assertAuthorized } from './iam';
import { ALLOWED_EMULATOR_PROJECT_ID, assertEmulatorOnly } from './emulatorGuard';
import type { AuditEventType, BackfillActor, BackfillRole, DurableAuditEvent } from './types';

export const BACKFILL_AUDIT_COLLECTION = 'backfillAuditLogs';

export class BackfillAuditImmutableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackfillAuditImmutableError';
  }
}

export interface NewAuditEventInput {
  runId: string;
  eventType: AuditEventType;
  actorId: string;
  actorRole: BackfillRole | 'UNAUTHORIZED';
  manifestHash: string;
  orgId?: string;
  targetOrgIds?: string[];
  outcome: string;
  details?: Record<string, unknown>;
}

function stripUndefinedDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => item === undefined ? null : stripUndefinedDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const cleanEntries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, stripUndefinedDeep(item)]);
      return Object.fromEntries(cleanEntries);
    }
  }
  return value;
}

function buildAuditDoc(input: NewAuditEventInput): {
  eventId: string;
  payload: Record<string, unknown>;
} {
  const eventId = `aud_${Date.now()}_${randomUUID().slice(0, 12)}`;
  const timestampIso = new Date().toISOString();
  const payload: Record<string, unknown> = {
    eventId,
    runId: input.runId,
    eventType: input.eventType,
    actorId: input.actorId,
    actorRole: input.actorRole,
    timestampIso,
    manifestHash: input.manifestHash,
    outcome: input.outcome,
    createdAt: FieldValue.serverTimestamp(),
  };

  if (input.orgId !== undefined) {
    payload.orgId = input.orgId;
  }
  if (input.targetOrgIds !== undefined) {
    payload.targetOrgIds = [...input.targetOrgIds];
  }
  if (input.details !== undefined) {
    payload.details = stripUndefinedDeep(input.details) as Record<string, unknown>;
  }

  return { eventId, payload };
}

/**
 * Append-only transaction writer used internally by the Backfill/Rollback engines.
 * Uses `tx.create()` so existing audit entries can never be overwritten.
 */
export function appendAuditEventInTx(
  db: Firestore,
  tx: Transaction,
  input: NewAuditEventInput
): string {
  assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID, db);
  const { eventId, payload } = buildAuditDoc(input);
  const ref = db.collection(BACKFILL_AUDIT_COLLECTION).doc(eventId);
  tx.create(ref, payload);
  return eventId;
}

/**
 * Append-only standalone audit writer for lifecycle/stop/rejection events.
 * Uses `ref.create()` to enforce strict immutability (fail if doc exists).
 */
export async function appendSystemAuditEvent(
  db: Firestore,
  input: NewAuditEventInput
): Promise<string> {
  assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID, db);
  const { eventId, payload } = buildAuditDoc(input);
  const ref = db.collection(BACKFILL_AUDIT_COLLECTION).doc(eventId);
  await ref.create(payload);
  return eventId;
}

/**
 * AUD-01 + IAM-01: Only AUDIT_READER is permitted to inspect durable audit logs.
 */
export async function readAuditLogs(
  db: Firestore,
  actor: BackfillActor,
  runId?: string
): Promise<DurableAuditEvent[]> {
  assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID, db);
  assertAuthorized(actor, 'audit:read');

  const colRef = db.collection(BACKFILL_AUDIT_COLLECTION);
  const snap = runId
    ? await colRef.where('runId', '==', runId).get()
    : await colRef.get();

  return snap.docs
    .map((d) => d.data() as DurableAuditEvent)
    .sort((a, b) => a.timestampIso.localeCompare(b.timestampIso) || a.eventId.localeCompare(b.eventId));
}

/**
 * AUD-01: No actor — including MIGRATION_EXECUTOR, ROLLBACK_EXECUTOR, PREVIEW_READER,
 * or AUDIT_READER — is ever permitted to modify a durable audit log entry.
 */
export async function attemptModifyAuditLog(
  db: Firestore,
  actor: BackfillActor,
  eventId: string,
  _patch: Record<string, unknown>
): Promise<never> {
  await appendSystemAuditEvent(db, {
    runId: 'audit-security-events',
    eventType: 'AUDIT_TAMPER_ATTEMPT',
    actorId: actor.actorId,
    actorRole: actor.role,
    manifestHash: 'none',
    outcome: 'DENIED',
    details: { attemptedAction: 'update', targetEventId: eventId },
  });
  throw new BackfillAuditImmutableError(
    `AUDIT_LOG_IMMUTABLE: Actor "${actor.actorId}" (${actor.role}) cannot modify audit event "${eventId}".`
  );
}

/**
 * AUD-01: No actor — including MIGRATION_EXECUTOR, ROLLBACK_EXECUTOR, PREVIEW_READER,
 * or AUDIT_READER — is ever permitted to delete a durable audit log entry.
 */
export async function attemptDeleteAuditLog(
  db: Firestore,
  actor: BackfillActor,
  eventId: string
): Promise<never> {
  await appendSystemAuditEvent(db, {
    runId: 'audit-security-events',
    eventType: 'AUDIT_TAMPER_ATTEMPT',
    actorId: actor.actorId,
    actorRole: actor.role,
    manifestHash: 'none',
    outcome: 'DENIED',
    details: { attemptedAction: 'delete', targetEventId: eventId },
  });
  throw new BackfillAuditImmutableError(
    `AUDIT_LOG_IMMUTABLE: Actor "${actor.actorId}" (${actor.role}) cannot delete audit event "${eventId}".`
  );
}
