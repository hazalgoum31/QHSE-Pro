import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

export const ALLOWED_EMULATOR_PROJECT_ID = 'demo-qhse-pro-security-test';
export const FORBIDDEN_PRODUCTION_PROJECT_ID = 'gentle-delight-vlcf1';

const LOCAL_EMULATOR_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const authorizedEmulatorDbs = new WeakMap<object, string>();

export class EmulatorGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmulatorGuardError';
  }
}

function assertLocalEmulatorHost(envName: string): string {
  const endpoint = process.env[envName]?.trim();
  if (!endpoint) {
    throw new EmulatorGuardError(
      envName + ' must point to a local Firebase Emulator. Production targets are forbidden.'
    );
  }
  const separator = endpoint.lastIndexOf(':');
  if (separator <= 0) {
    throw new EmulatorGuardError('Invalid ' + envName + ' "' + endpoint + '". Expected host:port.');
  }
  const hostname = endpoint.slice(0, separator).toLowerCase();
  const port = Number(endpoint.slice(separator + 1));
  if (!LOCAL_EMULATOR_HOSTS.has(hostname) || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new EmulatorGuardError(envName + ' "' + endpoint + '" is not a local emulator endpoint.');
  }
  return endpoint;
}

export function assertEmulatorOnly(
  projectId: string = ALLOWED_EMULATOR_PROJECT_ID,
  db?: Firestore
): { host: string; projectId: string } {
  const host = assertLocalEmulatorHost('FIRESTORE_EMULATOR_HOST');
  if (!projectId || projectId === FORBIDDEN_PRODUCTION_PROJECT_ID || !projectId.startsWith('demo-')) {
    throw new EmulatorGuardError('Project "' + projectId + '" is rejected. Only isolated demo-* emulator projects are permitted.');
  }
  if (db && authorizedEmulatorDbs.get(db as object) !== projectId) {
    throw new EmulatorGuardError(
      'UNTRUSTED_FIRESTORE_INSTANCE: Only the Firestore instance created by getEmulatorAdminDb() is accepted.'
    );
  }
  return { host, projectId };
}

function getOrCreateEmulatorAdminApp(projectId: string): App {
  const appName = 'qhse-backfill-emulator-' + projectId;
  const existing = getApps().find((candidate) => candidate.name === appName);
  if (existing) {
    if (existing.options.projectId !== projectId) {
      throw new EmulatorGuardError('EMULATOR_APP_PROJECT_MISMATCH: Unexpected Admin app project ID.');
    }
    return existing;
  }
  return initializeApp({ projectId }, appName);
}

export function getEmulatorAdminDb(projectId: string = ALLOWED_EMULATOR_PROJECT_ID): Firestore {
  if (projectId !== ALLOWED_EMULATOR_PROJECT_ID) {
    throw new EmulatorGuardError('UNAPPROVED_EMULATOR_PROJECT: Use only the isolated QHSE security-test project.');
  }
  assertEmulatorOnly(projectId);
  const db = getFirestore(getOrCreateEmulatorAdminApp(projectId));
  authorizedEmulatorDbs.set(db as object, projectId);
  return db;
}

export function getEmulatorAdminAuth(): Auth {
  assertEmulatorOnly();
  assertLocalEmulatorHost('FIREBASE_AUTH_EMULATOR_HOST');
  return getAuth(getOrCreateEmulatorAdminApp(ALLOWED_EMULATOR_PROJECT_ID));
}
