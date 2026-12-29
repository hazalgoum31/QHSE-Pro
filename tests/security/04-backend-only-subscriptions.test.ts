import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDocs, setDoc, updateDoc } from 'firebase/firestore';
import {
  assertFails,
  assertSucceeds,
  authedDb,
  createEmulatorEnv,
  IDENTITIES,
  IDS,
  seedBaselineFixtures,
  serverTimestamp,
} from './emulatorHelpers';

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedBaselineFixtures(testEnv);
});

describe('Phase 1 — Backend-only tenant metrics and subscription vouchers', () => {
  it('denies tenantMetrics writes from organization admins, verified outsiders, and platform owner', async () => {
    for (const identity of [IDENTITIES.orgAAdmin, IDENTITIES.outsiderVerified, IDENTITIES.platformOwner]) {
      const db = authedDb(testEnv, identity);
      await assertFails(setDoc(doc(db, 'tenantMetrics', IDS.metricA), {
        plan: 'enterprise',
        subscriptionStatus: 'active',
        expiresAt: '2099-12-31',
        maxSites: 500,
        annualPriceUsd: 999999,
        updatedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(doc(db, 'tenantMetrics', IDS.metricA), {
        annualPriceUsd: 1,
        updatedAt: serverTimestamp(),
      }));
    }
  });

  it('allows Platform Owner to list vouchers but denies direct voucher mutations', async () => {
    const owner = authedDb(testEnv, IDENTITIES.platformOwner);
    await assertSucceeds(getDocs(collection(owner, 'subscriptionVouchers')));
    await assertFails(setDoc(doc(owner, 'subscriptionVouchers', 'KEY-CLIENT-CREATE'), {
      plan: 'annual',
      maxSites: 5,
      durationDays: 365,
      annualPriceUsd: 100,
      status: 'available',
      createdAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(owner, 'subscriptionVouchers', IDS.voucherAvail), {
      status: 'redeemed',
      redeemedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(doc(owner, 'subscriptionVouchers', IDS.voucherAvail)));
  });

  it('denies tenant users direct voucher redemption', async () => {
    const admin = authedDb(testEnv, IDENTITIES.orgAAdmin);
    await assertFails(updateDoc(doc(admin, 'subscriptionVouchers', IDS.voucherAvail), {
      status: 'redeemed',
      redeemedAt: serverTimestamp(),
    }));
  });
});
