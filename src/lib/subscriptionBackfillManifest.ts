/**
 * Stage 5 — immutable planning manifest and rollback assessment.
 *
 * Pure functions only: no Firebase imports, network access, filesystem access,
 * or migration/write executor. A manifest is a plan, not proof of application.
 */
import type {
  SubscriptionBackfillPreview,
  SubscriptionBackfillPreviewRow,
} from './subscriptionBackfillPreview';

export const SUBSCRIPTION_BACKFILL_CALCULATION_VERSION = 'subscription-access-until-v1';

export interface SubscriptionBackfillManifestEntry {
  readonly orgId: string;
  /** Explicitly preserves absence separately from a stored null value. */
  readonly beforeExists: false;
  readonly beforeValue: null;
  readonly proposedValue: string;
  readonly sourceStatus: 'active' | 'trial';
  readonly sourceExpiry: string;
  readonly decision: 'SET_FUTURE_DEADLINE' | 'SET_HISTORICAL_DEADLINE';
}

export interface SubscriptionBackfillManifest {
  readonly schemaVersion: 1;
  readonly mode: 'PLAN_ONLY';
  readonly runId: string;
  readonly createdAt: string;
  readonly asOfDate: string;
  readonly calculationVersion: string;
  readonly entries: readonly SubscriptionBackfillManifestEntry[];
}

export interface ManifestOptions {
  runId: string;
  createdAt: string;
  preview: SubscriptionBackfillPreview;
  calculationVersion?: string;
}

function isCanonicalIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Mirrors Preview's exclusive deadline calculation: midnight UTC after expiry. */
function expectedAccessUntil(expiry: string): string {
  const date = new Date(expiry + 'T00:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString();
}

type ManifestCandidateRow = SubscriptionBackfillPreviewRow & {
  decision: 'SET_FUTURE_DEADLINE' | 'SET_HISTORICAL_DEADLINE';
};

function isCandidate(row: SubscriptionBackfillPreviewRow): row is ManifestCandidateRow {
  return row.decision === 'SET_FUTURE_DEADLINE' ||
    row.decision === 'SET_HISTORICAL_DEADLINE';
}

/** Builds a deterministic plan; it never writes or mutates its input. */
export function buildSubscriptionBackfillManifest(
  options: ManifestOptions
): SubscriptionBackfillManifest {
  const { runId, createdAt, preview } = options;
  const calculationVersion = options.calculationVersion ?? SUBSCRIPTION_BACKFILL_CALCULATION_VERSION;

  if (!runId.trim() || runId.length > 128 || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error('runId must be 1–128 characters using letters, numbers, dot, underscore, or hyphen.');
  }
  if (!isCanonicalIsoTimestamp(createdAt)) {
    throw new Error('createdAt must be a canonical ISO-8601 UTC timestamp.');
  }
  if (!calculationVersion.trim() || calculationVersion.length > 80) {
    throw new Error('calculationVersion must be a non-empty version identifier.');
  }
  if (preview.mode !== 'READ_ONLY_PREVIEW' || !isCalendarDate(preview.asOfDate)) {
    throw new Error('A valid read-only Preview result is required.');
  }

  const seen = new Set<string>();
  const entries = preview.rows.filter(isCandidate).map((row) => {
    if (!row.orgId.trim() || seen.has(row.orgId)) {
      throw new Error('Preview contains an empty or duplicate organization ID.');
    }
    seen.add(row.orgId);

    if (row.currentAccessUntil !== 'MISSING' || row.currentAccessUntilValue !== null) {
      throw new Error('Manifest candidates must have a missing original access deadline.');
    }
    if (row.status !== 'active' && row.status !== 'trial') {
      throw new Error('Only active or trial organizations can enter the manifest.');
    }
    if (!isCalendarDate(row.subscriptionExpiresAt) || !isCanonicalIsoTimestamp(row.proposedAccessUntil)) {
      throw new Error('Manifest candidate contains an invalid source expiry or proposed deadline.');
    }

    const expectedDeadline = expectedAccessUntil(row.subscriptionExpiresAt);
    if (row.proposedAccessUntil !== expectedDeadline) {
      throw new Error('Proposed deadline does not match the exclusive UTC deadline derived from source expiry.');
    }
    const expectedDecision = row.subscriptionExpiresAt < preview.asOfDate
      ? 'SET_HISTORICAL_DEADLINE'
      : 'SET_FUTURE_DEADLINE';
    if (row.decision !== expectedDecision) {
      throw new Error('Manifest decision does not match source expiry and Preview as-of date.');
    }

    return Object.freeze({
      orgId: row.orgId,
      beforeExists: false as const,
      beforeValue: null,
      proposedValue: row.proposedAccessUntil,
      sourceStatus: row.status,
      sourceExpiry: row.subscriptionExpiresAt,
      decision: row.decision,
    });
  });

  return Object.freeze({
    schemaVersion: 1 as const,
    mode: 'PLAN_ONLY' as const,
    runId,
    createdAt,
    asOfDate: preview.asOfDate,
    calculationVersion,
    entries: Object.freeze(entries),
  });
}

export type RollbackDecision =
  | 'NOT_APPLIED'
  | 'RESTORE_ORIGINAL'
  | 'ALREADY_RESTORED'
  | 'CONFLICT';

export interface StoredDeadlineState {
  exists: boolean;
  value?: unknown;
}

export interface RollbackAssessment {
  decision: RollbackDecision;
  reason: string;
  restoreState?: { exists: false };
}

function normalizeDeadline(value: unknown): string | null {
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value && typeof value === 'object') {
    const candidate = value as { toDate?: () => Date; seconds?: number; _seconds?: number; nanoseconds?: number; _nanoseconds?: number };
    if (typeof candidate.toDate === 'function') {
      const date = candidate.toDate();
      return date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    const seconds = candidate.seconds ?? candidate._seconds;
    const nanos = candidate.nanoseconds ?? candidate._nanoseconds ?? 0;
    if (typeof seconds === 'number' && typeof nanos === 'number') {
      const date = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
  }
  return null;
}

/**
 * Assesses rollback using compare-before-restore semantics.
 * The caller must supply the value confirmed as written by this run.
 * A mismatch is a conflict and must never be overwritten.
 */
export function assessSubscriptionBackfillRollback(
  entry: SubscriptionBackfillManifestEntry,
  current: StoredDeadlineState,
  appliedValue: string | null
): RollbackAssessment {
  if (appliedValue === null) {
    return { decision: 'NOT_APPLIED', reason: 'No successful write by this run is recorded.' };
  }
  if (!isCanonicalIsoTimestamp(appliedValue) || appliedValue !== entry.proposedValue) {
    return { decision: 'CONFLICT', reason: 'Recorded applied value does not match this manifest entry.' };
  }

  if (current.exists && normalizeDeadline(current.value) === appliedValue) {
    return {
      decision: 'RESTORE_ORIGINAL',
      reason: 'Current value still equals the value written by this run.',
      restoreState: { exists: false },
    };
  }
  if (!current.exists && entry.beforeExists === false) {
    return { decision: 'ALREADY_RESTORED', reason: 'The original field-absent state is already restored.' };
  }
  return {
    decision: 'CONFLICT',
    reason: 'Current field differs from this run’s applied value; a later change must be preserved.',
  };
}
