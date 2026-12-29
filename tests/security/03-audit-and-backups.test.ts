import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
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

describe('Phase 0 — Immutable Audit Trails & Backup Isolation', () => {
  it('prevents updating or deleting riskHistory and activityLog even by Org Admin or Platform Owner', async () => {
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    const ownerDb = authedDb(testEnv, IDENTITIES.platformOwner);

    await assertSucceeds(getDoc(doc(adminA, 'riskHistory', IDS.historyA1)));
    await assertSucceeds(getDoc(doc(adminA, 'activityLog', IDS.activityA1)));

    // Dirty Dozen #8: Audit history tampering must fail
    await assertFails(
      updateDoc(doc(adminA, 'riskHistory', IDS.historyA1), {
        note: 'Tampered audit note',
      })
    );
    await assertFails(deleteDoc(doc(adminA, 'riskHistory', IDS.historyA1)));
    await assertFails(
      updateDoc(doc(adminA, 'activityLog', IDS.activityA1), {
        summary: 'Tampered log summary',
      })
    );
    await assertFails(deleteDoc(doc(adminA, 'activityLog', IDS.activityA1)));

    // Platform owner also blocked from reading or deleting tenant logs
    await assertFails(getDoc(doc(ownerDb, 'activityLog', IDS.activityA1)));
    await assertFails(deleteDoc(doc(ownerDb, 'activityLog', IDS.activityA1)));
  });

  it('prevents site_manager from listing org activityLog and enforces backup chunk isolation', async () => {
    const mgrA = authedDb(testEnv, IDENTITIES.orgASiteManager1);
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    const adminB = authedDb(testEnv, IDENTITIES.orgBAdmin);

    // Site manager cannot read or list activityLog or backups
    await assertFails(getDoc(doc(mgrA, 'activityLog', IDS.activityA1)));
    await assertFails(getDocs(query(collection(mgrA, 'activityLog'), where('orgId', '==', IDS.orgA))));
    await assertFails(getDoc(doc(mgrA, 'backups', IDS.backupA1)));
    await assertFails(getDoc(doc(mgrA, 'backups', IDS.backupA1, 'chunks', 'risks-0')));

    // Org B admin cannot read or write chunks inside Org A backup
    await assertFails(getDoc(doc(adminB, 'backups', IDS.backupA1)));
    await assertFails(getDoc(doc(adminB, 'backups', IDS.backupA1, 'chunks', 'risks-0')));
    await assertFails(
      setDoc(doc(adminB, 'backups', IDS.backupA1, 'chunks', 'evil-0'), {
        collectionName: 'risks',
        chunkIndex: 1,
        docsCount: 0,
        docs: [],
        createdAt: serverTimestamp(),
      })
    );

    // Org A admin CAN read its own backup and chunk
    await assertSucceeds(getDoc(doc(adminA, 'backups', IDS.backupA1)));
    await assertSucceeds(getDoc(doc(adminA, 'backups', IDS.backupA1, 'chunks', 'risks-0')));
  });
});
