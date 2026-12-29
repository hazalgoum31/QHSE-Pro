import { describe, expect, it } from 'vitest';
import { buildSubscriptionBackfillPreview } from '../../src/lib/subscriptionBackfillPreview';
import {
  assessSubscriptionBackfillRollback,
  buildSubscriptionBackfillManifest,
  SUBSCRIPTION_BACKFILL_CALCULATION_VERSION,
} from '../../src/lib/subscriptionBackfillManifest';

const createdAt = '2026-12-29T12:00:00.000Z';

function makeManifest() {
  const preview = buildSubscriptionBackfillPreview([
    { id: 'org-active', subscriptionStatus: 'active', subscriptionExpiresAt: '2027-03-31' },
    { id: 'org-trial-past', subscriptionStatus: 'trial', subscriptionExpiresAt: '2026-12-01' },
    {
      id: 'org-existing',
      subscriptionStatus: 'active',
      subscriptionExpiresAt: '2027-12-31',
      subscriptionAccessUntil: null,
    },
    { id: 'org-expired', subscriptionStatus: 'expired', subscriptionExpiresAt: '2027-12-31' },
  ], '2026-12-29');

  return buildSubscriptionBackfillManifest({ runId: 'stage5-run-001', createdAt, preview });
}

describe('Subscription backfill Stage 5 — manifest and rollback safety', () => {
  it('builds a deterministic plan-only manifest for eligible records only', () => {
    const manifest = makeManifest();

    expect(manifest.mode).toBe('PLAN_ONLY');
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.calculationVersion).toBe(SUBSCRIPTION_BACKFILL_CALCULATION_VERSION);
    expect(manifest.entries).toHaveLength(2);
    expect(manifest.entries[0]).toMatchObject({
      orgId: 'org-active',
      beforeExists: false,
      beforeValue: null,
      proposedValue: '2027-04-01T00:00:00.000Z',
      sourceStatus: 'active',
      sourceExpiry: '2027-03-31',
      decision: 'SET_FUTURE_DEADLINE',
    });
    expect(manifest.entries[1]).toMatchObject({
      orgId: 'org-trial-past',
      proposedValue: '2026-12-02T00:00:00.000Z',
      decision: 'SET_HISTORICAL_DEADLINE',
    });
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.entries)).toBe(true);
    expect(Object.isFrozen(manifest.entries[0])).toBe(true);
  });

  it('rejects a tampered proposed deadline that does not derive from source expiry', () => {
    const preview = buildSubscriptionBackfillPreview([
      { id: 'org-tampered', subscriptionStatus: 'active', subscriptionExpiresAt: '2027-03-31' },
    ], '2026-12-29');
    const tamperedPreview = {
      ...preview,
      rows: preview.rows.map((row) => ({
        ...row,
        proposedAccessUntil: '2030-01-01T00:00:00.000Z',
      })),
    };

    expect(() => buildSubscriptionBackfillManifest({
      runId: 'tampered-deadline', createdAt, preview: tamperedPreview,
    })).toThrow(/does not match.*source expiry/i);
  });

  it('rejects a forged future or historical decision inconsistent with as-of date', () => {
    const preview = buildSubscriptionBackfillPreview([
      { id: 'org-decision', subscriptionStatus: 'trial', subscriptionExpiresAt: '2026-12-01' },
    ], '2026-12-29');
    const tamperedPreview = {
      ...preview,
      rows: preview.rows.map((row) => ({
        ...row,
        decision: 'SET_FUTURE_DEADLINE' as const,
      })),
    };

    expect(() => buildSubscriptionBackfillManifest({
      runId: 'tampered-decision', createdAt, preview: tamperedPreview,
    })).toThrow(/decision does not match/i);
  });

  it('preserves field absence separately from an existing null field', () => {
    const manifest = makeManifest();
    const candidate = manifest.entries.find((entry) => entry.orgId === 'org-active');
    expect(candidate?.beforeExists).toBe(false);
    expect(candidate?.beforeValue).toBeNull();
    // An existing null value is not a migration candidate and never enters the manifest.
    expect(manifest.entries.some((entry) => entry.orgId === 'org-existing')).toBe(false);
  });

  it('rejects invalid run metadata and duplicate candidate IDs', () => {
    const preview = buildSubscriptionBackfillPreview([
      { id: 'org-1', subscriptionStatus: 'active', subscriptionExpiresAt: '2027-03-31' },
    ], '2026-12-29');

    expect(() => buildSubscriptionBackfillManifest({
      runId: 'bad run id', createdAt, preview,
    })).toThrow(/runId/);
    expect(() => buildSubscriptionBackfillManifest({
      runId: 'run-1', createdAt: 'not-a-date', preview,
    })).toThrow(/createdAt/);

    const duplicatePreview = {
      ...preview,
      rows: [preview.rows[0], { ...preview.rows[0] }],
    };
    expect(() => buildSubscriptionBackfillManifest({
      runId: 'run-duplicate', createdAt, preview: duplicatePreview,
    })).toThrow(/duplicate/);
  });

  it('allows rollback only when the current value exactly matches this run’s applied value', () => {
    const entry = makeManifest().entries[0];
    expect(assessSubscriptionBackfillRollback(
      entry,
      { exists: true, value: new Date(entry.proposedValue) },
      entry.proposedValue
    )).toMatchObject({
      decision: 'RESTORE_ORIGINAL',
      restoreState: { exists: false },
    });
  });

  it('preserves a later renewal or changed value as a conflict', () => {
    const entry = makeManifest().entries[0];
    const assessment = assessSubscriptionBackfillRollback(
      entry,
      { exists: true, value: '2028-01-01T00:00:00.000Z' },
      entry.proposedValue
    );
    expect(assessment.decision).toBe('CONFLICT');
    expect(assessment.restoreState).toBeUndefined();
  });

  it('is idempotent after the original absent state has already been restored', () => {
    const entry = makeManifest().entries[0];
    expect(assessSubscriptionBackfillRollback(
      entry,
      { exists: false },
      entry.proposedValue
    ).decision).toBe('ALREADY_RESTORED');
  });

  it('does not roll back a record that was never applied', () => {
    const entry = makeManifest().entries[0];
    expect(assessSubscriptionBackfillRollback(
      entry,
      { exists: false },
      null
    ).decision).toBe('NOT_APPLIED');
  });

  it('fails closed when the recorded applied value does not match the manifest', () => {
    const entry = makeManifest().entries[0];
    expect(assessSubscriptionBackfillRollback(
      entry,
      { exists: true, value: entry.proposedValue },
      '2028-01-01T00:00:00.000Z'
    ).decision).toBe('CONFLICT');
  });
});
