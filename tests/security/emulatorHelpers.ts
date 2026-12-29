import { readFileSync } from 'node:fs';
import { getEmulatorAdminAuth } from '../../server/backfill/emulatorGuard';
import { resolveBackfillActor } from '../../server/backfill/iam';
import type { BackfillActor, BackfillRole } from '../../server/backfill/types';
import { resolve } from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  doc,
  serverTimestamp,
  setDoc,
  Timestamp,
  type Firestore,
} from 'firebase/firestore';

export const EMULATOR_PROJECT_ID = 'demo-qhse-pro-security-test';

export const IDENTITIES = {
  platformOwner: {
    uid: 'uid-platform-owner',
    email: 'hamouda14250@gmail.com',
    email_verified: true,
  },
  unverifiedOwnerSpoof: {
    uid: 'uid-owner-spoof',
    email: 'hamouda14250@gmail.com',
    email_verified: false,
  },
  orgAAdmin: {
    uid: 'uid-org-a-admin',
    email: 'admin-a@org-a.example',
    email_verified: true,
  },
  orgASiteManager1: {
    uid: 'uid-org-a-mgr1',
    email: 'mgr1@org-a.example',
    email_verified: true,
  },
  orgAPendingUser: {
    uid: 'uid-org-a-pending',
    email: 'pending@org-a.example',
    email_verified: true,
  },
  orgASuspendedUser: {
    uid: 'uid-org-a-suspended',
    email: 'suspended@org-a.example',
    email_verified: true,
  },
  orgBAdmin: {
    uid: 'uid-org-b-admin',
    email: 'admin-b@org-b.example',
    email_verified: true,
  },
  expiredOrgCAdmin: {
    uid: 'uid-org-c-admin',
    email: 'admin-c@org-c.example',
    email_verified: true,
  },
  outsiderVerified: {
    uid: 'uid-outsider',
    email: 'outsider@external.example',
    email_verified: true,
  },
} as const;

export const IDS = {
  orgA: 'org-alpha-test',
  orgB: 'org-beta-test',
  orgCExpired: 'org-gamma-expired',
  siteA1: 'site-a1',
  siteA2: 'site-a2',
  siteB1: 'site-b1',
  siteC1: 'site-c1',
  riskA1: 'risk-a1',
  riskA2: 'risk-a2',
  riskB1: 'risk-b1',
  riskC1: 'risk-c1',
  capaA1: 'capa-a1',
  incidentA1: 'inc-a1',
  historyA1: 'rh-a1',
  activityA1: 'log-a1',
  backupA1: 'bkp-a1',
  metricA: 'mtr-alpha-01',
  metricB: 'mtr-beta-01',
  voucherAvail: 'KEY-AVAIL-0001',
  pollActive: 'poll-2026-01',
} as const;

export async function createEmulatorEnv(): Promise<RulesTestEnvironment> {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const [host, portRaw] = emulatorHost.split(':');
  const port = Number(portRaw) || 8080;

  return initializeTestEnvironment({
    projectId: EMULATOR_PROJECT_ID,
    firestore: {
      rules,
      host: host || '127.0.0.1',
      port,
    },
  });
}

export function asFirestore(ctx: RulesTestContext): Firestore {
  return ctx.firestore() as unknown as Firestore;
}

export function authedDb(
  testEnv: RulesTestEnvironment,
  identity: { uid: string; email: string; email_verified: boolean }
): Firestore {
  return asFirestore(
    testEnv.authenticatedContext(identity.uid, {
      email: identity.email,
      email_verified: identity.email_verified,
    })
  );
}

export { assertFails, assertSucceeds, serverTimestamp };

/**
 * Seeds completely synthetic multi-tenant baseline fixtures with security rules disabled.
 * Never touches live Firebase or real accounts.
 */
export async function seedBaselineFixtures(testEnv: RulesTestEnvironment): Promise<void> {
  const nowTs = Timestamp.now();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = asFirestore(ctx);

    // Organizations: Org A (active annual), Org B (active trial), Org C (expired/suspended)
    await setDoc(doc(db, 'organizations', IDS.orgA), {
      name: 'Alpha Industrial Test',
      slug: 'ws-alpha-secret-01',
      accessCode: 'QHSE-ALPH-0001-TEST',
      metricId: IDS.metricA,
      adminEmail: IDENTITIES.orgAAdmin.email,
      plan: 'annual',
      subscriptionStatus: 'active',
      subscriptionStartsAt: '2026-01-01',
      subscriptionExpiresAt: '2027-12-31',
      subscriptionAccessUntil: Timestamp.fromDate(new Date('2028-01-01T00:00:00.000Z')),
      maxSites: 10,
      annualPriceUsd: 600,
      termsAcceptedAt: nowTs,
      termsVersion: '2026-1',
      ownerId: IDENTITIES.orgAAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'organizations', IDS.orgB), {
      name: 'Beta Logistics Test',
      slug: 'ws-beta-secret-02',
      accessCode: 'QHSE-BETA-0002-TEST',
      metricId: IDS.metricB,
      adminEmail: IDENTITIES.orgBAdmin.email,
      plan: 'trial',
      subscriptionStatus: 'trial',
      subscriptionStartsAt: '2026-06-01',
      subscriptionExpiresAt: '2027-06-01',
      subscriptionAccessUntil: Timestamp.fromDate(new Date('2027-06-02T00:00:00.000Z')),
      maxSites: 5,
      annualPriceUsd: 0,
      termsAcceptedAt: nowTs,
      termsVersion: '2026-1',
      ownerId: IDENTITIES.orgBAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'organizations', IDS.orgCExpired), {
      name: 'Gamma Expired Test',
      slug: 'ws-gamma-expired-03',
      accessCode: 'QHSE-GAMM-0003-TEST',
      adminEmail: IDENTITIES.expiredOrgCAdmin.email,
      plan: 'trial',
      subscriptionStatus: 'expired',
      subscriptionStartsAt: '2025-01-01',
      subscriptionExpiresAt: '2025-05-01',
      subscriptionAccessUntil: Timestamp.fromDate(new Date('2025-05-02T00:00:00.000Z')),
      maxSites: 5,
      annualPriceUsd: 0,
      termsAcceptedAt: nowTs,
      termsVersion: '2026-1',
      ownerId: IDENTITIES.expiredOrgCAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    // Directory entries
    await setDoc(doc(db, 'orgDirectory', 'ws-alpha-secret-01'), {
      orgId: IDS.orgA,
      name: 'Alpha Industrial Test',
      slug: 'ws-alpha-secret-01',
      active: true,
      updatedAt: nowTs,
    });

    // Users
    await setDoc(doc(db, 'users', IDENTITIES.orgAAdmin.uid), {
      orgId: IDS.orgA,
      email: IDENTITIES.orgAAdmin.email,
      displayName: 'Alpha Admin',
      role: 'admin',
      status: 'active',
      siteIds: [],
      ownerId: IDENTITIES.orgAAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'users', IDENTITIES.orgASiteManager1.uid), {
      orgId: IDS.orgA,
      email: IDENTITIES.orgASiteManager1.email,
      displayName: 'Alpha Site1 Manager',
      role: 'site_manager',
      status: 'active',
      siteIds: [IDS.siteA1],
      ownerId: IDENTITIES.orgASiteManager1.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'users', IDENTITIES.orgAPendingUser.uid), {
      orgId: IDS.orgA,
      email: IDENTITIES.orgAPendingUser.email,
      displayName: 'Alpha Pending',
      role: 'site_manager',
      status: 'pending',
      siteIds: [IDS.siteA1],
      ownerId: IDENTITIES.orgAPendingUser.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'users', IDENTITIES.orgASuspendedUser.uid), {
      orgId: IDS.orgA,
      email: IDENTITIES.orgASuspendedUser.email,
      displayName: 'Alpha Suspended',
      role: 'site_manager',
      status: 'suspended',
      siteIds: [IDS.siteA1],
      ownerId: IDENTITIES.orgASuspendedUser.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'users', IDENTITIES.orgBAdmin.uid), {
      orgId: IDS.orgB,
      email: IDENTITIES.orgBAdmin.email,
      displayName: 'Beta Admin',
      role: 'admin',
      status: 'active',
      siteIds: [],
      ownerId: IDENTITIES.orgBAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'users', IDENTITIES.expiredOrgCAdmin.uid), {
      orgId: IDS.orgCExpired,
      email: IDENTITIES.expiredOrgCAdmin.email,
      displayName: 'Gamma Expired Admin',
      role: 'admin',
      status: 'active',
      siteIds: [],
      ownerId: IDENTITIES.expiredOrgCAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    // Sites
    await setDoc(doc(db, 'sites', IDS.siteA1), {
      orgId: IDS.orgA,
      code: 'A-01',
      name: 'Alpha Plant 1',
      region: 'North',
      active: true,
      ownerId: IDENTITIES.orgAAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'sites', IDS.siteA2), {
      orgId: IDS.orgA,
      code: 'A-02',
      name: 'Alpha Plant 2',
      region: 'South',
      active: true,
      ownerId: IDENTITIES.orgAAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'sites', IDS.siteB1), {
      orgId: IDS.orgB,
      code: 'B-01',
      name: 'Beta Yard 1',
      region: 'West',
      active: true,
      ownerId: IDENTITIES.orgBAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'sites', IDS.siteC1), {
      orgId: IDS.orgCExpired,
      code: 'C-01',
      name: 'Gamma Expired Site',
      region: 'East',
      active: true,
      ownerId: IDENTITIES.expiredOrgCAdmin.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    // Risks
    const baseRisk = {
      code: 'RSK-001',
      process: 'Production',
      activity: 'Pressing',
      hazardSource: 'Hydraulic press',
      potentialHazard: 'Pinch point',
      consequences: 'Hand injury',
      category: 'safety',
      referenceType: 'legal',
      ownerName: 'Alpha Admin',
      initialSeverity: 5,
      initialProbability: 4,
      initialScore: 20,
      residualSeverity: 3,
      residualProbability: 2,
      residualScore: 6,
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
    };

    await setDoc(doc(db, 'risks', IDS.riskA1), {
      ...baseRisk,
      orgId: IDS.orgA,
      siteId: IDS.siteA1,
      ownerId: IDENTITIES.orgAAdmin.uid,
    });
    await setDoc(doc(db, 'risks', IDS.riskA2), {
      ...baseRisk,
      code: 'RSK-002',
      orgId: IDS.orgA,
      siteId: IDS.siteA2,
      ownerId: IDENTITIES.orgAAdmin.uid,
    });
    await setDoc(doc(db, 'risks', IDS.riskB1), {
      ...baseRisk,
      code: 'RSK-B01',
      orgId: IDS.orgB,
      siteId: IDS.siteB1,
      ownerId: IDENTITIES.orgBAdmin.uid,
    });
    await setDoc(doc(db, 'risks', IDS.riskC1), {
      ...baseRisk,
      code: 'RSK-C01',
      orgId: IDS.orgCExpired,
      siteId: IDS.siteC1,
      ownerId: IDENTITIES.expiredOrgCAdmin.uid,
    });

    // CAPA & Incident in Org A / Site A1
    await setDoc(doc(db, 'actions', IDS.capaA1), {
      orgId: IDS.orgA,
      siteId: IDS.siteA1,
      code: 'CAPA-001',
      sourceType: 'risk',
      actionType: 'corrective',
      title: 'Install light curtain',
      description: 'Retrofit machine guard on press line 1',
      priority: 'high',
      assigneeName: 'Alpha Site1 Manager',
      dueDate: '2027-02-01',
      status: 'completed',
      ownerId: IDENTITIES.orgASiteManager1.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'incidents', IDS.incidentA1), {
      orgId: IDS.orgA,
      siteId: IDS.siteA1,
      code: 'INC-001',
      date: '2026-12-01',
      location: 'Bay 1',
      type: 'near_miss',
      title: 'Loose pallet rack bolt',
      description: 'Found during morning walkdown',
      lostWorkDays: 0,
      status: 'open',
      ownerId: IDENTITIES.orgASiteManager1.uid,
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    // Audit trails & Backup manifest
    await setDoc(doc(db, 'riskHistory', IDS.historyA1), {
      orgId: IDS.orgA,
      riskId: IDS.riskA1,
      siteId: IDS.siteA1,
      action: 'created',
      note: 'Initial risk entry',
      newScore: 6,
      newStatus: 'active',
      ownerId: IDENTITIES.orgAAdmin.uid,
      actorName: 'Alpha Admin',
      createdAt: nowTs,
    });

    await setDoc(doc(db, 'activityLog', IDS.activityA1), {
      orgId: IDS.orgA,
      siteId: IDS.siteA1,
      module: 'risks',
      action: 'create_risk',
      summary: 'Created RSK-001',
      ownerId: IDENTITIES.orgAAdmin.uid,
      actorName: 'Alpha Admin',
      createdAt: nowTs,
    });

    await setDoc(doc(db, 'backups', IDS.backupA1), {
      orgId: IDS.orgA,
      label: 'Alpha Backup 1',
      ownerId: IDENTITIES.orgAAdmin.uid,
      createdByName: 'Alpha Admin',
      totalDocs: 1,
      collectionsCount: 15,
      formatVersion: '2.0',
      createdAt: nowTs,
    });

    await setDoc(doc(db, 'backups', IDS.backupA1, 'chunks', 'risks-0'), {
      collectionName: 'risks',
      chunkIndex: 0,
      docsCount: 1,
      docs: [{ id: IDS.riskA1, data: { code: 'RSK-001' } }],
      createdAt: nowTs,
    });

    // Anonymous tenantMetrics & Voucher & Poll
    await setDoc(doc(db, 'tenantMetrics', IDS.metricA), {
      plan: 'annual',
      subscriptionStatus: 'active',
      expiresAt: '2027-12-31',
      maxSites: 10,
      annualPriceUsd: 600,
      updatedAt: nowTs,
    });

    await setDoc(doc(db, 'subscriptionVouchers', IDS.voucherAvail), {
      plan: 'annual',
      maxSites: 25,
      durationDays: 365,
      annualPriceUsd: 900,
      status: 'available',
      createdAt: nowTs,
    });

    await setDoc(doc(db, 'platformPolls', IDS.pollActive), {
      question: 'How useful is the new CAPA workflow?',
      options: ['Very useful', 'Somewhat useful', 'Needs work'],
      allowRating: true,
      allowComment: true,
      active: true,
      publishedAt: '2026-12-28',
      ownerId: IDENTITIES.platformOwner.uid,
      createdAt: nowTs,
    });
  });
}


/**
 * Issues synthetic, server-claimed operator identities through the Auth Emulator
 * and resolves the resulting signed ID token with the same verifier used by Backfill.
 */
export async function createTestBackfillActor(
  role: BackfillRole,
  uid: string,
  email: string
): Promise<BackfillActor> {
  const auth = getEmulatorAdminAuth();
  try {
    await auth.getUser(uid);
    await auth.updateUser(uid, { email, emailVerified: true });
  } catch {
    await auth.createUser({
      uid,
      email,
      emailVerified: true,
      displayName: 'Synthetic Backfill Operator',
    });
  }

  const customToken = await auth.createCustomToken(uid, { qhseBackfillRole: role });
  const rawHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
  const host = rawHost.replace(/^https?:\/\//, '');
  if (!host) throw new Error('FIREBASE_AUTH_EMULATOR_HOST must be set for Backfill IAM tests.');

  const response = await fetch(
    'http://' + host + '/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const payload = await response.json() as { idToken?: string; error?: { message?: string } };
  if (!response.ok || !payload.idToken) {
    throw new Error('Auth Emulator custom-token exchange failed: ' + (payload.error?.message || response.statusText));
  }
  return resolveBackfillActor(payload.idToken);
}
