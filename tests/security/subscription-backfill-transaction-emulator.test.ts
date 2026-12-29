import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  doc,
  getDoc,
  runTransaction,
  setDoc,
  Timestamp,
  type Firestore,
} from 'firebase/firestore';
import type { SubscriptionBackfillManifest, SubscriptionBackfillManifestEntry } from '../../src/lib/subscriptionBackfillManifest';
import { buildSubscriptionBackfillManifest } from '../../src/lib/subscriptionBackfillManifest';
import { buildSubscriptionBackfillPreview } from '../../src/lib/subscriptionBackfillPreview';
import {
  asFirestore,
  createEmulatorEnv,
  EMULATOR_PROJECT_ID,
} from './emulatorHelpers';

type EmulatorApplyResult = 'APPLIED' | 'ALREADY_APPLIED' | 'CONFLICT';

interface ApplyOptions {
  /** Test-only fault injection: abort after queuing writes but before commit. */
  abortBeforeCommit?: boolean;
}

function assertEmulatorTestEnvironment(): void {
  const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
  const projectId = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? '';
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host) || projectId !== EMULATOR_PROJECT_ID) {
    throw new Error('Stage 6 transaction tests require the isolated Firebase Emulator project.');
  }
}

function sameTimestamp(value: unknown, expectedIso: string): boolean {
  if (value instanceof Timestamp) return value.toDate().toISOString() === expectedIso;
  if (value instanceof Date) return value.toISOString() === expectedIso;
  return false;
}

function sameManifestEntries(
  stored: unknown,
  entries: readonly SubscriptionBackfillManifestEntry[]
): boolean {
  if (!Array.isArray(stored) || stored.length !== entries.length) return false;
  return entries.every((entry, index) => {
    const item = stored[index] as Record<string, unknown> | undefined;
    return item?.orgId === entry.orgId &&
      item?.sourceStatus === entry.sourceStatus &&
      item?.sourceExpiry === entry.sourceExpiry &&
      item?.proposedValue === entry.proposedValue;
  });
}

/**
 * Test-only transaction harness. It is intentionally located under tests/,
 * uses a reserved Emulator-only collection, and is not imported by app code
 * or Cloud Functions. It is not a migration executor.
 */
async function applyManifestInEmulatorTest(
  db: Firestore,
  manifest: SubscriptionBackfillManifest,
  options: ApplyOptions = {}
): Promise<EmulatorApplyResult> {
  assertEmulatorTestEnvironment();

  if (manifest.mode !== 'PLAN_ONLY' || manifest.entries.length === 0) {
    throw new Error('A non-empty plan-only manifest is required.');
  }

  const seen = new Set<string>();
  for (const entry of manifest.entries) {
    if (!entry.orgId || seen.has(entry.orgId) ||
        entry.beforeExists !== false || entry.beforeValue !== null ||
        !['active', 'trial'].includes(entry.sourceStatus)) {
      throw new Error('Manifest entry failed Stage 6 precondition validation.');
    }
    seen.add(entry.orgId);
  }

  const runRef = doc(db, '__stage6EmulatorRuns', manifest.runId);
  const organizationRefs = manifest.entries.map((entry) => doc(db, 'organizations', entry.orgId));

  return runTransaction(db, async (transaction) => {
    // All reads happen before any queued writes.
    const runSnapshot = await transaction.get(runRef);
    const organizationSnapshots = await Promise.all(
      organizationRefs.map((reference) => transaction.get(reference))
    );

    if (runSnapshot.exists()) {
      const stored = runSnapshot.data();
      if (stored.calculationVersion !== manifest.calculationVersion ||
          !sameManifestEntries(stored.entries, manifest.entries)) {
        return 'CONFLICT';
      }
      const stillMatches = organizationSnapshots.every((snapshot, index) =>
        snapshot.exists() &&
        sameTimestamp(snapshot.get('subscriptionAccessUntil'), manifest.entries[index].proposedValue)
      );
      return stillMatches ? 'ALREADY_APPLIED' : 'CONFLICT';
    }

    const sourceStateMatches = organizationSnapshots.every((snapshot, index) => {
      if (!snapshot.exists()) return false;
      const data = snapshot.data();
      return data.subscriptionStatus === manifest.entries[index].sourceStatus &&
        data.subscriptionExpiresAt === manifest.entries[index].sourceExpiry &&
        !Object.prototype.hasOwnProperty.call(data, 'subscriptionAccessUntil');
    });

    if (!sourceStateMatches) return 'CONFLICT';

    organizationSnapshots.forEach((_snapshot, index) => {
      transaction.update(organizationRefs[index], {
        subscriptionAccessUntil: Timestamp.fromDate(new Date(manifest.entries[index].proposedValue)),
      });
    });

    transaction.set(runRef, {
      mode: 'EMULATOR_TEST_ONLY',
      state: 'APPLIED',
      runId: manifest.runId,
      calculationVersion: manifest.calculationVersion,
      entries: manifest.entries.map((entry) => ({
        orgId: entry.orgId,
        sourceStatus: entry.sourceStatus,
        sourceExpiry: entry.sourceExpiry,
        proposedValue: entry.proposedValue,
      })),
    });

    if (options.abortBeforeCommit) {
      throw new Error('Injected Stage 6 test abort before transaction commit.');
    }
    return 'APPLIED';
  }, { maxAttempts: 5 });
}

function createManifest(runId: string, orgs: Array<{ id: string; status?: 'active' | 'trial'; expiry?: string }>): SubscriptionBackfillManifest {
  const preview = buildSubscriptionBackfillPreview(
    orgs.map((org) => ({
      id: org.id,
      subscriptionStatus: org.status ?? 'active',
      subscriptionExpiresAt: org.expiry ?? '2027-03-31',
    })),
    '2026-12-29'
  );
  return buildSubscriptionBackfillManifest({
    runId,
    createdAt: '2026-12-29T12:00:00.000Z',
    preview,
  });
}

let testEnv: Awaited<ReturnType<typeof createEmulatorEnv>>;

beforeAll(async () => {
  assertEmulatorTestEnvironment();
  testEnv = await createEmulatorEnv();
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

async function withSeededOrganizations(
  organizations: Array<{ id: string; status?: string; expiry?: string }>,
  run: (db: Firestore) => Promise<void>
): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = asFirestore(context);
    for (const organization of organizations) {
      await setDoc(doc(db, 'organizations', organization.id), {
        subscriptionStatus: organization.status ?? 'active',
        subscriptionExpiresAt: organization.expiry ?? '2027-03-31',
      });
    }
    await run(db);
  });
}

describe('Subscription backfill Stage 6 — Emulator transaction and concurrency model', () => {
  it('commits organization deadlines and the run marker atomically', async () => {
    const manifest = createManifest('stage6-atomic-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('APPLIED');

      const organization = await getDoc(doc(db, 'organizations', 'stage6-org-a'));
      const run = await getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId));
      expect(sameTimestamp(organization.get('subscriptionAccessUntil'), '2027-04-01T00:00:00.000Z')).toBe(true);
      expect(run.exists()).toBe(true);
      expect(run.data()?.state).toBe('APPLIED');
      expect(run.data()?.mode).toBe('EMULATOR_TEST_ONLY');
    });
  });

  it('is idempotent when the same run is submitted again', async () => {
    const manifest = createManifest('stage6-idempotent-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('APPLIED');
      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('ALREADY_APPLIED');

      const runs = await getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId));
      expect(runs.exists()).toBe(true);
    });
  });

  it('allows only one commit when the same run is submitted concurrently', async () => {
    const manifest = createManifest('stage6-race-same-run', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      const outcomes = await Promise.all([
        applyManifestInEmulatorTest(db, manifest),
        applyManifestInEmulatorTest(db, manifest),
      ]);
      expect(outcomes.filter((value) => value === 'APPLIED')).toHaveLength(1);
      expect(outcomes.filter((value) => value === 'ALREADY_APPLIED')).toHaveLength(1);

      const run = await getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId));
      expect(run.exists()).toBe(true);
    });
  });

  it('rejects a competing run after another run claims the same organization', async () => {
    const first = createManifest('stage6-race-run-a', [{ id: 'stage6-org-a' }]);
    const second = createManifest('stage6-race-run-b', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      const outcomes = await Promise.all([
        applyManifestInEmulatorTest(db, first),
        applyManifestInEmulatorTest(db, second),
      ]);
      expect(outcomes.filter((value) => value === 'APPLIED')).toHaveLength(1);
      expect(outcomes.filter((value) => value === 'CONFLICT')).toHaveLength(1);

      const runA = await getDoc(doc(db, '__stage6EmulatorRuns', first.runId));
      const runB = await getDoc(doc(db, '__stage6EmulatorRuns', second.runId));
      expect(Number(runA.exists()) + Number(runB.exists())).toBe(1);
    });
  });


  it('preserves a concurrent trusted renewal regardless of commit order', async () => {
    const manifest = createManifest('stage6-renewal-race-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      const renewal = runTransaction(db, async (transaction) => {
        const reference = doc(db, 'organizations', 'stage6-org-a');
        const snapshot = await transaction.get(reference);
        if (!snapshot.exists()) throw new Error('Organization fixture is missing.');
        transaction.update(reference, {
          subscriptionExpiresAt: '2028-03-31',
          subscriptionAccessUntil: Timestamp.fromDate(new Date('2028-04-01T00:00:00.000Z')),
        });
      });

      const backfill = applyManifestInEmulatorTest(db, manifest);
      const [, backfillResult] = await Promise.all([renewal, backfill]);

      const organization = await getDoc(doc(db, 'organizations', 'stage6-org-a'));
      expect(organization.get('subscriptionExpiresAt')).toBe('2028-03-31');
      expect(sameTimestamp(
        organization.get('subscriptionAccessUntil'),
        '2028-04-01T00:00:00.000Z'
      )).toBe(true);
      expect(['APPLIED', 'CONFLICT']).toContain(backfillResult);
    });
  });

  it('fails closed when source status or expiry changed after Preview', async () => {
    const manifest = createManifest('stage6-stale-source-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a', expiry: '2027-03-31' }], async (db) => {
      await setDoc(doc(db, 'organizations', 'stage6-org-a'), {
        subscriptionStatus: 'active',
        subscriptionExpiresAt: '2028-03-31',
      });
      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('CONFLICT');

      const organization = await getDoc(doc(db, 'organizations', 'stage6-org-a'));
      expect(organization.get('subscriptionAccessUntil')).toBeUndefined();
      expect((await getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId))).exists()).toBe(false);
    });
  });

  it('does not partially update a multi-organization manifest when one source is stale', async () => {
    const manifest = createManifest('stage6-atomic-batch-001', [
      { id: 'stage6-org-a' },
      { id: 'stage6-org-b' },
    ]);

    await withSeededOrganizations([
      { id: 'stage6-org-a' },
      { id: 'stage6-org-b', expiry: '2028-03-31' },
    ], async (db) => {
      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('CONFLICT');

      const [orgA, orgB, run] = await Promise.all([
        getDoc(doc(db, 'organizations', 'stage6-org-a')),
        getDoc(doc(db, 'organizations', 'stage6-org-b')),
        getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId)),
      ]);
      expect(orgA.get('subscriptionAccessUntil')).toBeUndefined();
      expect(orgB.get('subscriptionAccessUntil')).toBeUndefined();
      expect(run.exists()).toBe(false);
    });
  });

  it('aborts all queued writes when the transaction fails before commit', async () => {
    const manifest = createManifest('stage6-abort-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      await expect(applyManifestInEmulatorTest(db, manifest, { abortBeforeCommit: true }))
        .rejects.toThrow(/Injected Stage 6 test abort/);

      const [organization, run] = await Promise.all([
        getDoc(doc(db, 'organizations', 'stage6-org-a')),
        getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId)),
      ]);
      expect(organization.get('subscriptionAccessUntil')).toBeUndefined();
      expect(run.exists()).toBe(false);
    });
  });

  it('rejects a manifest when the target field already exists, including null', async () => {
    const manifest = createManifest('stage6-existing-field-001', [{ id: 'stage6-org-a' }]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      await setDoc(doc(db, 'organizations', 'stage6-org-a'), {
        subscriptionAccessUntil: null,
      }, { merge: true });

      expect(await applyManifestInEmulatorTest(db, manifest)).toBe('CONFLICT');
      expect((await getDoc(doc(db, '__stage6EmulatorRuns', manifest.runId))).exists()).toBe(false);
    });
  });

  it('does not treat a reused run ID with a different manifest as idempotent', async () => {
    const first = createManifest('stage6-run-id-collision', [{ id: 'stage6-org-a' }]);
    const second = createManifest('stage6-run-id-collision', [
      { id: 'stage6-org-a', expiry: '2027-04-30' },
    ]);

    await withSeededOrganizations([{ id: 'stage6-org-a' }], async (db) => {
      expect(await applyManifestInEmulatorTest(db, first)).toBe('APPLIED');
      expect(await applyManifestInEmulatorTest(db, second)).toBe('CONFLICT');
    });
  });
});
