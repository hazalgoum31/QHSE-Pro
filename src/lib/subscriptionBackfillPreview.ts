/**
 * Read-only planning logic for the subscriptionAccessUntil backfill.
 *
 * This module deliberately has no Firebase imports and performs no I/O.
 * It accepts an already-read snapshot and returns a preview only.
 */
export type SubscriptionBackfillStatus = 'active' | 'trial' | 'expired' | 'suspended';

export interface SubscriptionBackfillInput {
  id: string;
  subscriptionStatus: unknown;
  subscriptionExpiresAt: unknown;
  /** Presence is significant: existing values are never overwritten by Preview. */
  subscriptionAccessUntil?: unknown;
}

export type SubscriptionBackfillDecision =
  | 'SET_FUTURE_DEADLINE'
  | 'SET_HISTORICAL_DEADLINE'
  | 'SKIP_ALREADY_PRESENT'
  | 'SKIP_NON_ACCESS_STATUS'
  | 'MANUAL_REVIEW_INVALID_STATUS'
  | 'MANUAL_REVIEW_INVALID_EXPIRY';

export interface SubscriptionBackfillPreviewRow {
  orgId: string;
  status: string;
  subscriptionExpiresAt: string | null;
  currentAccessUntil: 'MISSING' | 'PRESENT';
  currentAccessUntilValue: string | null;
  proposedAccessUntil: string | null;
  decision: SubscriptionBackfillDecision;
  reason: string;
}

export interface SubscriptionBackfillPreview {
  mode: 'READ_ONLY_PREVIEW';
  asOfDate: string;
  scanned: number;
  counts: Record<SubscriptionBackfillDecision, number>;
  rows: SubscriptionBackfillPreviewRow[];
}

function isIsoCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function existingDeadlineAsIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') return value;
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

function nextUtcDay(date: string): string {
  const parsed = new Date(date + 'T00:00:00.000Z');
  parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parsed.toISOString();
}

/**
 * Builds a deterministic, read-only preview.
 *
 * Active/trial organizations with valid expiry dates receive a proposed deadline.
 * Expired/suspended organizations are skipped, regardless of their expiry date.
 * A historical deadline is never moved forward to the current date.
 */
export function buildSubscriptionBackfillPreview(
  organizations: readonly SubscriptionBackfillInput[],
  asOfDate: string
): SubscriptionBackfillPreview {
  if (!isIsoCalendarDate(asOfDate)) {
    throw new Error('asOfDate must be a valid YYYY-MM-DD UTC calendar date.');
  }

  const counts: SubscriptionBackfillPreview['counts'] = {
    SET_FUTURE_DEADLINE: 0,
    SET_HISTORICAL_DEADLINE: 0,
    SKIP_ALREADY_PRESENT: 0,
    SKIP_NON_ACCESS_STATUS: 0,
    MANUAL_REVIEW_INVALID_STATUS: 0,
    MANUAL_REVIEW_INVALID_EXPIRY: 0,
  };

  const rows = organizations.map((org): SubscriptionBackfillPreviewRow => {
    const status = typeof org.subscriptionStatus === 'string' ? org.subscriptionStatus : '';
    const expiry = typeof org.subscriptionExpiresAt === 'string' ? org.subscriptionExpiresAt : null;
    const hasCurrentValue = Object.prototype.hasOwnProperty.call(org, 'subscriptionAccessUntil');

    let decision: SubscriptionBackfillDecision;
    let proposedAccessUntil: string | null = null;
    let reason: string;

    if (hasCurrentValue) {
      decision = 'SKIP_ALREADY_PRESENT';
      reason = 'The field already exists; Preview never overwrites existing values.';
    } else if (!['active', 'trial', 'expired', 'suspended'].includes(status)) {
      decision = 'MANUAL_REVIEW_INVALID_STATUS';
      reason = 'Missing or unsupported subscription status; manual review is required.';
    } else if (!isIsoCalendarDate(expiry)) {
      decision = 'MANUAL_REVIEW_INVALID_EXPIRY';
      reason = 'Expiry must be a real YYYY-MM-DD calendar date; no date is inferred.';
    } else if (status === 'expired' || status === 'suspended') {
      decision = 'SKIP_NON_ACCESS_STATUS';
      reason = 'Expired or suspended organizations are excluded; no access is granted.';
    } else {
      proposedAccessUntil = nextUtcDay(expiry);
      if (expiry < asOfDate) {
        decision = 'SET_HISTORICAL_DEADLINE';
        reason = 'The expiry date is in the past; the proposed deadline remains historical and cannot extend access.';
      } else {
        decision = 'SET_FUTURE_DEADLINE';
        reason = 'The proposed exclusive UTC deadline is midnight after the existing expiry date.';
      }
    }

    counts[decision] += 1;
    return {
      orgId: org.id,
      status,
      subscriptionExpiresAt: expiry,
      currentAccessUntil: hasCurrentValue ? 'PRESENT' : 'MISSING',
      currentAccessUntilValue: hasCurrentValue ? existingDeadlineAsIso(org.subscriptionAccessUntil) : null,
      proposedAccessUntil,
      decision,
      reason,
    };
  });

  return {
    mode: 'READ_ONLY_PREVIEW',
    asOfDate,
    scanned: organizations.length,
    counts,
    rows,
  };
}
