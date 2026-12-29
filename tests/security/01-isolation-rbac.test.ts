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
  asFirestore,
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

describe('Phase 0 — Multi-Tenant Isolation, Site RBAC & Dirty Dozen Baseline', () => {
  it('denies all unauthenticated reads and writes on tenant collections', async () => {
    const anon = asFirestore(testEnv.unauthenticatedContext());
    await assertFails(getDoc(doc(anon, 'organizations', IDS.orgA)));
    await assertFails(getDoc(doc(anon, 'users', IDENTITIES.orgAAdmin.uid)));
    await assertFails(getDoc(doc(anon, 'risks', IDS.riskA1)));
    await assertFails(getDocs(query(collection(anon, 'risks'), where('orgId', '==', IDS.orgA))));
    await assertFails(getDocs(collection(anon, 'orgDirectory')));
  });

  it('enforces cross-tenant isolation between Org A and Org B admins', async () => {
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    const adminB = authedDb(testEnv, IDENTITIES.orgBAdmin);

    // Org A can read its own org and risks
    await assertSucceeds(getDoc(doc(adminA, 'organizations', IDS.orgA)));
    await assertSucceeds(getDoc(doc(adminA, 'risks', IDS.riskA1)));

    // Org A cannot read, list, or mutate Org B
    await assertFails(getDoc(doc(adminA, 'organizations', IDS.orgB)));
    await assertFails(getDoc(doc(adminA, 'sites', IDS.siteB1)));
    await assertFails(getDoc(doc(adminA, 'risks', IDS.riskB1)));
    await assertFails(getDocs(query(collection(adminA, 'risks'), where('orgId', '==', IDS.orgB))));
    await assertFails(
      updateDoc(doc(adminA, 'risks', IDS.riskB1), {
        reviewNote: 'Cross-tenant tamper',
        updatedAt: serverTimestamp(),
      })
    );

    // Org B cannot read Org A's users or risks
    await assertFails(getDoc(doc(adminB, 'users', IDENTITIES.orgAAdmin.uid)));
    await assertFails(getDocs(query(collection(adminB, 'users'), where('orgId', '==', IDS.orgA))));
  });

  it('enforces site-level isolation for site_manager (assigned site-a1 only)', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    await assertSucceeds(getDoc(doc(mgr, 'sites', IDS.siteA1)));
    await assertSucceeds(getDoc(doc(mgr, 'risks', IDS.riskA1)));

    // Dirty Dozen #3: Cross-site read & write denied
    await assertFails(getDoc(doc(mgr, 'sites', IDS.siteA2)));
    await assertFails(getDoc(doc(mgr, 'risks', IDS.riskA2)));
    await assertFails(
      updateDoc(doc(mgr, 'risks', IDS.riskA2), {
        reviewNote: 'Cross-site write',
        updatedAt: serverTimestamp(),
      })
    );
  });

  it('allows an assigned site manager to update an allowed risk review field', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    await assertSucceeds(
      updateDoc(doc(mgr, 'risks', IDS.riskA1), {
        reviewNote: 'Stage 7 permitted review update',
        updatedAt: serverTimestamp(),
      })
    );

    const updatedRisk = await getDoc(doc(mgr, 'risks', IDS.riskA1));
    if (!updatedRisk.exists()) throw new Error('Risk fixture unexpectedly missing.');
    if (updatedRisk.get('reviewNote') !== 'Stage 7 permitted review update') {
      throw new Error('Allowed reviewNote update was not persisted.');
    }
  });

  it('denies a site manager from archiving an active risk', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);

    await assertFails(
      updateDoc(doc(mgr, 'risks', IDS.riskA1), {
        status: 'archived',
        updatedAt: serverTimestamp(),
      })
    );

    const unchangedRisk = await getDoc(doc(mgr, 'risks', IDS.riskA1));
    if (!unchangedRisk.exists()) throw new Error('Risk fixture unexpectedly missing.');
    if (unchangedRisk.get('status') !== 'active') {
      throw new Error('Denied archive request changed the risk status.');
    }
  });

  it('blocks pending and suspended users from accessing tenant data', async () => {
    const pendingDb = authedDb(testEnv, IDENTITIES.orgAPendingUser);
    const suspendedDb = authedDb(testEnv, IDENTITIES.orgASuspendedUser);

    await assertFails(getDoc(doc(pendingDb, 'risks', IDS.riskA1)));
    await assertFails(getDoc(doc(suspendedDb, 'risks', IDS.riskA1)));
    await assertFails(getDocs(query(collection(suspendedDb, 'risks'), where('orgId', '==', IDS.orgA))));
  });

  it('blocks Platform Owner from reading/listing tenant organizations, users, or operational records', async () => {
    const ownerDb = authedDb(testEnv, IDENTITIES.platformOwner);

    // Platform owner CAN read anonymous metrics & active polls
    await assertSucceeds(getDocs(collection(ownerDb, 'tenantMetrics')));
    await assertSucceeds(getDocs(collection(ownerDb, 'platformPolls')));

    // Platform owner CANNOT read or list tenant organizations, users, sites, risks, or directory list
    await assertFails(getDoc(doc(ownerDb, 'organizations', IDS.orgA)));
    await assertFails(getDocs(collection(ownerDb, 'organizations')));
    await assertFails(getDocs(collection(ownerDb, 'orgDirectory')));
    await assertFails(getDoc(doc(ownerDb, 'users', IDENTITIES.orgAAdmin.uid)));
    await assertFails(getDocs(collection(ownerDb, 'users')));
    await assertFails(getDoc(doc(ownerDb, 'sites', IDS.siteA1)));
    await assertFails(getDoc(doc(ownerDb, 'risks', IDS.riskA1)));
  });

  it('enforces Dirty Dozen #1, #2, #9, #10, #11: privilege escalation, unverified spoof, CAPA verify, risk archive, PII list', async () => {
    const mgr = authedDb(testEnv, IDENTITIES.orgASiteManager1);
    const unverifiedOwner = authedDb(testEnv, IDENTITIES.unverifiedOwnerSpoof);

    // #1 Self-privilege escalation
    await assertFails(
      updateDoc(doc(mgr, 'users', IDENTITIES.orgASiteManager1.uid), {
        role: 'admin',
        updatedAt: serverTimestamp(),
      })
    );

    // #2 Unverified bootstrap email spoof
    await assertFails(getDocs(collection(unverifiedOwner, 'tenantMetrics')));
    await assertFails(getDocs(collection(unverifiedOwner, 'sites')));

    // #9 Unauthorized CAPA verification by site manager (Admin succeeds)
    await assertFails(
      updateDoc(doc(mgr, 'actions', IDS.capaA1), {
        status: 'verified',
        updatedAt: serverTimestamp(),
      })
    );
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);
    await assertSucceeds(
      updateDoc(doc(adminA, 'actions', IDS.capaA1), {
        status: 'verified',
        verifiedBy: 'Alpha Admin',
        effective: true,
        updatedAt: serverTimestamp(),
      })
    );

    // #11 Blanket /users PII list by non-admin
    await assertFails(getDocs(query(collection(mgr, 'users'), where('orgId', '==', IDS.orgA))));
  });

  it('enforces Dirty Dozen #4, #5, #6, #7, #12: schema bounds, IDs, ownerId/createdAt immutability, timestamps, scores', async () => {
    const adminA = authedDb(testEnv, IDENTITIES.orgAAdmin);

    // #4 Shadow ghost field
    await assertFails(
      setDoc(doc(adminA, 'risks', 'risk-shadow-01'), {
        orgId: IDS.orgA,
        siteId: IDS.siteA1,
        code: 'RSK-999',
        process: 'P',
        activity: 'A',
        hazardSource: 'H',
        potentialHazard: 'PH',
        consequences: 'C',
        category: 'safety',
        referenceType: 'legal',
        ownerName: 'Alpha Admin',
        initialSeverity: 2,
        initialProbability: 2,
        initialScore: 4,
        residualSeverity: 1,
        residualProbability: 1,
        residualScore: 1,
        status: 'active',
        isApproved: true,
        ownerId: IDENTITIES.orgAAdmin.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );

    // #5 ID poisoning (invalid characters / length)
    await assertFails(
      setDoc(doc(adminA, 'risks', 'bad$id$with$symbols'), {
        orgId: IDS.orgA,
        siteId: IDS.siteA1,
      })
    );

    // #6 Immortal ownerId tampering
    await assertFails(
      updateDoc(doc(adminA, 'risks', IDS.riskA1), {
        ownerId: IDENTITIES.orgBAdmin.uid,
        updatedAt: serverTimestamp(),
      })
    );

    // #7 Client-spoofed timestamp instead of serverTimestamp()
    await assertFails(
      setDoc(doc(adminA, 'incidents', 'inc-spoof-ts'), {
        orgId: IDS.orgA,
        siteId: IDS.siteA1,
        code: 'INC-999',
        date: '2026-12-01',
        location: 'Zone 1',
        type: 'near_miss',
        title: 'Spoofed time',
        description: 'Testing timestamp check',
        lostWorkDays: 0,
        status: 'open',
        ownerId: IDENTITIES.orgAAdmin.uid,
        createdAt: new Date('2020-01-01T00:00:00Z'),
        updatedAt: serverTimestamp(),
      })
    );

    // #12 Out-of-bounds risk score
    await assertFails(
      setDoc(doc(adminA, 'risks', 'risk-oob-01'), {
        orgId: IDS.orgA,
        siteId: IDS.siteA1,
        code: 'RSK-OOB',
        process: 'P',
        activity: 'A',
        hazardSource: 'H',
        potentialHazard: 'PH',
        consequences: 'C',
        category: 'safety',
        referenceType: 'legal',
        ownerName: 'Alpha Admin',
        initialSeverity: 9,
        initialProbability: 5,
        initialScore: 45,
        residualSeverity: 1,
        residualProbability: 1,
        residualScore: 1,
        status: 'active',
        ownerId: IDENTITIES.orgAAdmin.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );

    // Delete on protected collections denied even for admin
    await assertFails(deleteDoc(doc(adminA, 'organizations', IDS.orgA)));
    await assertFails(deleteDoc(doc(adminA, 'risks', IDS.riskA1)));
  });
});
