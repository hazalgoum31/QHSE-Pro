import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

export const ALLOWED_EMULATOR_PROJECT_ID = 'demo-qhse-pro-security-test';
export const FORBIDDEN_PRODUCTION_PROJECT_ID = 'gentle-delight-vlcf1';

const LOCAL_EMULATOR_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class EmulatorGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmulatorGuardError';
  }
}

/**
 * Hard safety guard ensuring the Backfill / Rollback Admin SDK can NEVER
 * initialize against or write to production Firestore.
 */
export function assertEmulatorOnly(projectId: string = ALLOWED_EMULATOR_PROJECT_ID): {
  host: string;
  projectId: string;
} {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  if (!emulatorHost) {
    throw new EmulatorGuardError(
      'PRODUCTION_TARGET_FORBIDDEN: FIRESTORE_EMULATOR_HOST must be set before initializing Admin SDK.'
    );
  }

  const lastColon = emulatorHost.lastIndexOf(':');
  if (lastColon <= 0) {
    throw new EmulatorGuardError(
      `PRODUCTION_TARGET_FORBIDDEN: Invalid FIRESTORE_EMULATOR_HOST "${emulatorHost}". Expected host:port.`
    );
  }

  const hostname = emulatorHost.slice(0, lastColon).toLowerCase();
  const port = Number(emulatorHost.slice(lastColon + 1));

  if (!LOCAL_EMULATOR_HOSTS.has(hostname) || !Number.isInteger(port) || port <= 0) {
    throw new EmulatorGuardError(
      `PRODUCTION_TARGET_FORBIDDEN: FIRESTORE_EMULATOR_HOST "${emulatorHost}" is not a local emulator endpoint.`
    );
  }

  if (
    !projectId ||
    projectId === FORBIDDEN_PRODUCTION_PROJECT_ID ||
    !projectId.startsWith('demo-')
  ) {
    throw new EmulatorGuardError(
      `PRODUCTION_TARGET_FORBIDDEN: Project "${projectId}" is rejected. Only isolated demo-* emulator projects are permitted.`
    );
  }

  return { host: emulatorHost, projectId };
}

export function getEmulatorAdminDb(projectId: string = ALLOWED_EMULATOR_PROJECT_ID): Firestore {
  const verified = assertEmulatorOnly(projectId);
  const appName = `qhse-backfill-emulator-${verified.projectId}`;
  const existing: App | undefined = getApps().find((a) => a.name === appName);
  const app = existing ?? initializeApp({ projectId: verified.projectId }, appName);
  return getFirestore(app);
}
