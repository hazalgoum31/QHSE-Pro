import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { doc, setDoc } from 'firebase/firestore';
import { asFirestore, createEmulatorEnv, seedBaselineFixtures } from './emulatorHelpers';
import { assertEmulatorOnly, initializeEmulatorInventoryDb, readOrganizationInventory } from '../../functions/scripts/subscription-inventory-preview';

const PROJECT_ID = 'demo-qhse-pro-security-test';
let testEnv: Awaited<ReturnType<typeof createEmulatorEnv>>;
let adminClient: ReturnType<typeof initializeEmulatorInventoryDb>;

beforeAll(async () => {
  testEnv = await createEmulatorEnv();
  adminClient = initializeEmulatorInventoryDb(PROJECT_ID, 'subscription-inventory-test');
});

afterAll(async () => {
  await testEnv?.cleanup();
  await adminClient?.deleteApp();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

describe('Read-only subscription inventory adapter — Emulator only', () => {
  it('reads every organization across multiple pages in stable ID order', async () => {
    await seedBaselineFixtures(testEnv);
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = asFirestore(ctx);
      for (const id of ['inventory-c', 'inventory-a', 'inventory-b']) {
        await setDoc(doc(db, 'organizations', id), {
          subscriptionStatus: 'active',
          subscriptionExpiresAt: '2027-03-31',
        });
      }
    });

    const rows = await readOrganizationInventory(adminClient, { asOfDate: '2026-12-29', pageSize: 2 });
    const ids = rows.map((row) => row.id);
    expect(ids).toHaveLength(6);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain('inventory-a');
    expect(ids).toContain('inventory-b');
    expect(ids).toContain('inventory-c');
  });

  it('returns an empty inventory for an empty organizations collection', async () => {
    await expect(readOrganizationInventory(adminClient, {
      asOfDate: '2026-12-29',
      pageSize: 2,
    })).resolves.toEqual([]);
  });

  it('does not mutate organization documents while reading inventory', async () => {
    await seedBaselineFixtures(testEnv);
    const beforeSnapshot = await adminClient.db.collection('organizations').get();
    const before = beforeSnapshot.docs.map((item) => ({
      id: item.id,
      data: item.data(),
    }));

    await readOrganizationInventory(adminClient, { asOfDate: '2026-12-29', pageSize: 1 });

    const afterSnapshot = await adminClient.db.collection('organizations').get();
    const after = afterSnapshot.docs.map((item) => ({
      id: item.id,
      data: item.data(),
    }));
    expect(after).toEqual(before);
  });

  it('refuses to run unless the local Emulator and isolated demo project are explicit', () => {
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '');
    vi.stubEnv('GCLOUD_PROJECT', '');
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(() => assertEmulatorOnly()).toThrow(/Emulator-only/);
    vi.unstubAllEnvs();
  });

  it('rejects a raw Admin Firestore instance that bypasses the Emulator client factory', async () => {
    await expect(readOrganizationInventory(
      adminClient.db as unknown as Parameters<typeof readOrganizationInventory>[0],
      { asOfDate: '2026-12-29', pageSize: 1 }
    )).rejects.toThrow(/factory-created Emulator client/);
  });

  it('revalidates the Emulator target for every inventory read', async () => {
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '203.0.113.10:8080');
    try {
      await expect(readOrganizationInventory(adminClient, {
        asOfDate: '2026-12-29',
        pageSize: 1,
      })).rejects.toThrow(/Emulator-only/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses to reuse an already initialized Firebase app name', () => {
    expect(() => initializeEmulatorInventoryDb(
      PROJECT_ID,
      'subscription-inventory-test'
    )).toThrow(/refusing to reuse/);
  });

  it('rejects invalid page sizes before issuing reads', async () => {
    await expect(readOrganizationInventory(adminClient, {
      asOfDate: '2026-12-29',
      pageSize: 0,
    })).rejects.toThrow(/pageSize/);
  });
});
