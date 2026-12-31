#!/usr/bin/env node
/**
 * Seeds the LOCAL Firestore emulator with synthetic demo data.
 * Targets 127.0.0.1:8080 only — it refuses to run against anything else,
 * so it can never touch the production database.
 *
 * Usage:  npm run emulators   (in one terminal)
 *         npm run seed:emulator   (in another terminal)
 */
import { projectId } from './emulator-project.mjs';

const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const [HOST, PORT_RAW] = FIRESTORE_HOST.split(':');
const PORT = Number(PORT_RAW) || 8080;

if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
  console.error(`Refusing to seed: emulator host "${HOST}" is not local.`);
  process.exit(1);
}

const base = `http://127.0.0.1:${PORT}/v1/projects/${projectId}/databases/(default)/documents`;

async function setDoc(collection, id, fields) {
  const doc = { fields: {} };
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) doc.fields[key] = { nullValue: null };
    else if (typeof value === 'boolean') doc.fields[key] = { booleanValue: value };
    else if (typeof value === 'number') {
      doc.fields[key] = Number.isInteger(value)
        ? { integerValue: String(value) }
        : { doubleValue: value };
    } else doc.fields[key] = { stringValue: String(value) };
  }
  const res = await fetch(`${base}/${collection}/${id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      // "owner" bypasses security rules inside the emulator only.
      Authorization: 'Bearer owner',
    },
    body: JSON.stringify(doc),
  });
  if (!res.ok) {
    console.error(`Failed to write ${collection}/${id}: ${res.status} ${await res.text()}`);
    process.exitCode = 1;
  }
}

const now = '2026-12-31T00:00:00.000Z';

const DEMO_USERS = {
  'demo-platform-owner': {
    email: 'owner@demo.local',
    role: 'admin',
    orgId: 'org-demo',
  },
  'demo-site-manager': {
    email: 'manager@demo.local',
    role: 'site_manager',
    orgId: 'org-demo',
  },
};

async function main() {
  console.log(`Seeding emulator project "${projectId}" at ${FIRESTORE_HOST} ...`);

  await setDoc('organizations', 'org-demo', {
    name: 'Demo Industrial Co. (LOCAL TEST)',
    slug: 'ws-demo-local-01',
    accessCode: 'QHSE-DEMO-0001-LOCAL',
    adminEmail: DEMO_USERS['demo-platform-owner'].email,
    plan: 'trial',
    subscriptionStatus: 'active',
    subscriptionStartsAt: '2026-01-01',
    subscriptionExpiresAt: '2027-12-31',
    maxSites: 10,
    annualPriceUsd: 0,
    createdAt: now,
    updatedAt: now,
  });

  await setDoc('orgDirectory', 'ws-demo-local-01', {
    orgId: 'org-demo',
    name: 'Demo Industrial Co. (LOCAL TEST)',
    slug: 'ws-demo-local-01',
    active: true,
    updatedAt: now,
  });

  await setDoc('sites', 'site-demo-1', {
    orgId: 'org-demo',
    code: 'D-01',
    name: 'Demo Plant 1',
    region: 'Riyadh',
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  await setDoc('sites', 'site-demo-2', {
    orgId: 'org-demo',
    code: 'D-02',
    name: 'Demo Warehouse',
    region: 'Jeddah',
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  await setDoc('users', 'demo-site-manager', {
    orgId: 'org-demo',
    email: DEMO_USERS['demo-site-manager'].email,
    displayName: 'Demo Site Manager',
    role: 'site_manager',
    status: 'active',
    siteIds: ['site-demo-1'],
    createdAt: now,
    updatedAt: now,
  });

  await setDoc('risks', 'risk-demo-1', {
    orgId: 'org-demo',
    siteId: 'site-demo-1',
    title: 'Example: working at height',
    category: 'safety',
    likelihood: 3,
    severity: 4,
    status: 'open',
    createdAt: now,
    updatedAt: now,
  });

  await setDoc('incidents', 'incident-demo-1', {
    orgId: 'org-demo',
    siteId: 'site-demo-1',
    title: 'Example: minor slip injury',
    severity: 'low',
    status: 'reported',
    createdAt: now,
    updatedAt: now,
  });

  console.log('Done. Demo data seeded into the local emulator only.');
  console.log('Note: the app signs in with Firebase Auth; create the matching');
  console.log('demo users in the Auth tab of the Emulator UI (http://127.0.0.1:4000).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
