import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDocs, setDoc } from 'firebase/firestore';
import {
  asFirestore,
  createEmulatorEnv,
  seedBaselineFixtures,
} from './emulatorHelpers';
import {
  buildSubscriptionBackfillPreview,
  type SubscriptionBackfillInput,
} from '../../src/lib/subscriptionBackfillPreview';

let testEnv: RulesTestEnvironment;
const AS_OF = '2026-12-29';

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = asFirestore(ctx);
    const fixtures = [
      { id: 'preview-active-future', subscriptionStatus: 'active', subscriptionExpiresAt: '2027-03-31' },
      { id: 'preview-trial-past', subscriptionStatus: 'trial', subscriptionExpiresAt: '2026-12-01' },
      { id: 'preview-expired-future', subscriptionStatus: 'expired', subscriptionExpiresAt: '2027-12-31' },
      { id: 'preview-suspended-future', subscriptionStatus: 'suspended', subscriptionExpiresAt: '2027-12-31' },
      { id: 'preview-invalid-date', subscriptionStatus: 'active', subscriptionExpiresAt: '2026-02-30' },
      { id: 'preview-invalid-status', subscriptionStatus: 'paused', subscriptionExpiresAt: '2027-12-31' },
      {
        id: 'preview-already-present',
        subscriptionStatus: 'active',
        subscriptionExpiresAt: '2027-12-31',
        subscriptionAccessUntil: new Date('2028-01-01T00:00:00.000Z'),
      },
    ];
    for (const fixture of fixtures) {
      const { id, ...data } = fixture;
      await setDoc(doc(db, 'organizations', id), data);
    }
  });
});

describe('Subscription Backfill Preview — Firestore Emulator fixtures', () => {
  it('classifies missing fields and computes UTC deadlines without extending expired subscriptions', async () => {
    let docs: SubscriptionBackfillInput[] = [];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snapshot = await getDocs(collection(asFirestore(ctx), 'organizations'));
      docs = snapshot.docs.map((item) => {
        const data = item.data();
        return {
          id: item.id,
          subscriptionStatus: data.subscriptionStatus,
          subscriptionExpiresAt: data.subscriptionExpiresAt,
          ...(Object.prototype.hasOwnProperty.call(data, 'subscriptionAccessUntil')
            ? { subscriptionAccessUntil: data.subscriptionAccessUntil }
            : {}),
        };
      });
    });

    const preview = buildSubscriptionBackfillPreview(docs, AS_OF);
    const row = (id: string) => preview.rows.find((item) => item.orgId === id);

    expect(preview.mode).toBe('READ_ONLY_PREVIEW');
    expect(row('preview-active-future')?.decision).toBe('SET_FUTURE_DEADLINE');
    expect(row('preview-active-future')?.proposedAccessUntil).toBe('2027-04-01T00:00:00.000Z');
    expect(row('preview-trial-past')?.decision).toBe('SET_HISTORICAL_DEADLINE');
    expect(row('preview-trial-past')?.proposedAccessUntil).toBe('2026-12-02T00:00:00.000Z');
    expect(row('preview-expired-future')?.decision).toBe('SKIP_NON_ACCESS_STATUS');
    expect(row('preview-expired-future')?.proposedAccessUntil).toBeNull();
    expect(row('preview-suspended-future')?.decision).toBe('SKIP_NON_ACCESS_STATUS');
    expect(row('preview-invalid-date')?.decision).toBe('MANUAL_REVIEW_INVALID_EXPIRY');
    expect(row('preview-invalid-status')?.decision).toBe('MANUAL_REVIEW_INVALID_STATUS');
    expect(row('preview-already-present')?.decision).toBe('SKIP_ALREADY_PRESENT');
    expect(row('preview-already-present')?.currentAccessUntil).toBe('PRESENT');
    expect(row('preview-already-present')?.currentAccessUntilValue).toBe('2028-01-01T00:00:00.000Z');
    expect(row('preview-active-future')?.currentAccessUntil).toBe('MISSING');
    expect(row('preview-active-future')?.currentAccessUntilValue).toBeNull();
    expect(preview.scanned).toBe(docs.length);
    expect(preview.counts.SKIP_NON_ACCESS_STATUS).toBe(2);
    expect(preview.counts.MANUAL_REVIEW_INVALID_EXPIRY).toBe(1);
    expect(preview.counts.MANUAL_REVIEW_INVALID_STATUS).toBe(1);

    // CI artifact: synthetic Emulator Preview report, never production data.
    const reportDirectory = resolve(process.cwd(), 'reports');
    mkdirSync(reportDirectory, { recursive: true });
    writeFileSync(
      resolve(reportDirectory, 'subscription-backfill-preview.json'),
      JSON.stringify(preview, null, 2) + '\\n',
      { encoding: 'utf8' }
    );

    expect(preview.counts.SET_FUTURE_DEADLINE).toBe(1);
    expect(preview.counts.SET_HISTORICAL_DEADLINE).toBe(1);
  });

  it('does not write or mutate any organization document while producing Preview', async () => {
    type StoredOrganization = { id: string; data: Record<string, unknown> };
    let before: StoredOrganization[] = [];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snapshot = await getDocs(collection(asFirestore(ctx), 'organizations'));
      before = snapshot.docs.map((item) => ({
        id: item.id,
        data: item.data() as Record<string, unknown>,
      }));
    });

    const input: SubscriptionBackfillInput[] = before.map(({ id, data }) => ({
      id,
      subscriptionStatus: data.subscriptionStatus,
      subscriptionExpiresAt: data.subscriptionExpiresAt,
      ...(Object.prototype.hasOwnProperty.call(data, 'subscriptionAccessUntil')
        ? { subscriptionAccessUntil: data.subscriptionAccessUntil }
        : {}),
    }));
    buildSubscriptionBackfillPreview(input, AS_OF);

    let after: StoredOrganization[] = [];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const snapshot = await getDocs(collection(asFirestore(ctx), 'organizations'));
      after = snapshot.docs.map((item) => ({
        id: item.id,
        data: item.data() as Record<string, unknown>,
      }));
    });
    expect(after).toEqual(before);
  });

  it('rejects invalid preview reference dates instead of guessing a timezone or date', () => {
    expect(() => buildSubscriptionBackfillPreview([], '2026-02-30')).toThrow(/valid YYYY-MM-DD/);
  });
});
