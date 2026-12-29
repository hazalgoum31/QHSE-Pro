import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deleteApp, getApps, initializeApp } from 'firebase-admin/app';
import {
  FieldPath,
  getFirestore,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import {
  buildSubscriptionBackfillPreview,
  type SubscriptionBackfillInput,
} from '../../src/lib/subscriptionBackfillPreview';

const EMULATOR_PROJECT_ID = 'demo-qhse-pro-security-test';
const DEFAULT_PAGE_SIZE = 200;

export interface InventoryOptions {
  asOfDate: string;
  pageSize?: number;
}

const EMULATOR_CLIENT_BRAND: unique symbol = Symbol('EmulatorInventoryClient');

export interface EmulatorInventoryClient {
  readonly db: Firestore;
  readonly deleteApp: () => Promise<void>;
  readonly projectId: string;
  readonly emulatorHost: string;
  readonly [EMULATOR_CLIENT_BRAND]: true;
}

function validatedEmulatorTarget(): { host: string; projectId: string } {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '';
  const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '';
  const hostIsLocal = /^(127\.0\.0\.1|localhost):\d+$/.test(host);

  if (!hostIsLocal || projectId !== EMULATOR_PROJECT_ID) {
    throw new Error(
      'Safety stop: inventory is Emulator-only. Set FIRESTORE_EMULATOR_HOST to localhost and project ID to ' +
      EMULATOR_PROJECT_ID + '. No live Firestore connection is permitted.'
    );
  }
  return { host, projectId };
}

export function assertEmulatorOnly(): void {
  validatedEmulatorTarget();
}

/** Creates a branded Admin SDK client only after validating the isolated local Emulator target. */
export function initializeEmulatorInventoryDb(
  projectId = EMULATOR_PROJECT_ID,
  appName = 'subscription-inventory-preview'
): EmulatorInventoryClient {
  const target = validatedEmulatorTarget();
  if (projectId !== EMULATOR_PROJECT_ID) {
    throw new Error('Safety stop: unexpected Emulator project ID.');
  }
  if (getApps().some((item) => item.name === appName)) {
    throw new Error('Safety stop: refusing to reuse an existing Firebase app for inventory reads.');
  }
  const app = initializeApp({ projectId }, appName);
  return Object.freeze({
    db: getFirestore(app),
    deleteApp: () => deleteApp(app),
    projectId: target.projectId,
    emulatorHost: target.host,
    [EMULATOR_CLIENT_BRAND]: true as const,
  });
}

function toInput(snapshot: QueryDocumentSnapshot): SubscriptionBackfillInput {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    subscriptionStatus: data.subscriptionStatus,
    subscriptionExpiresAt: data.subscriptionExpiresAt,
    ...(Object.prototype.hasOwnProperty.call(data, 'subscriptionAccessUntil')
      ? { subscriptionAccessUntil: data.subscriptionAccessUntil }
      : {}),
  };
}

/** Reads organizations in stable document-ID order through a factory-created Emulator client only. */
export async function readOrganizationInventory(
  client: EmulatorInventoryClient,
  options: InventoryOptions
): Promise<SubscriptionBackfillInput[]> {
  const target = validatedEmulatorTarget();
  if (!client || client[EMULATOR_CLIENT_BRAND] !== true ||
      client.projectId !== target.projectId || client.emulatorHost !== target.host) {
    throw new Error('Safety stop: inventory reader requires the active factory-created Emulator client.');
  }
  const db = client.db;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    throw new Error('pageSize must be an integer between 1 and 500.');
  }

  const organizations: SubscriptionBackfillInput[] = [];
  let cursor: QueryDocumentSnapshot | undefined;

  while (true) {
    let pageQuery = db.collection('organizations')
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);

    const page = await pageQuery.get();
    if (page.empty) break;

    organizations.push(...page.docs.map(toInput));
    cursor = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
  }

  return organizations;
}

function parseArgs(argv: string[]): { asOfDate: string; pageSize: number; output?: string } {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!['--as-of-date', '--page-size', '--output'].includes(key)) {
      throw new Error('Unsupported argument: ' + key);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + key);
    values.set(key, value);
    i += 1;
  }

  const asOfDate = values.get('--as-of-date');
  if (!asOfDate) throw new Error('--as-of-date YYYY-MM-DD is required.');
  const rawPageSize = values.get('--page-size') ?? String(DEFAULT_PAGE_SIZE);
  const pageSize = Number(rawPageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    throw new Error('--page-size must be an integer between 1 and 500.');
  }
  return { asOfDate, pageSize, output: values.get('--output') };
}

async function main(): Promise<void> {
  assertEmulatorOnly();
  const args = parseArgs(process.argv.slice(2));
  const emulatorClient = initializeEmulatorInventoryDb(
    EMULATOR_PROJECT_ID,
    'subscription-inventory-cli-emulator'
  );

  try {
    const organizations = await readOrganizationInventory(emulatorClient, {
      asOfDate: args.asOfDate,
      pageSize: args.pageSize,
    });
    const report = buildSubscriptionBackfillPreview(organizations, args.asOfDate);
    const json = JSON.stringify(report, null, 2);

    if (args.output) {
      const outputPath = resolve(args.output);
      writeFileSync(outputPath, json + '\n', { encoding: 'utf8', flag: 'wx' });
      process.stdout.write('Read-only inventory report written to ' + outputPath + '\n');
    } else {
      process.stdout.write(json + '\n');
    }
  } finally {
    await emulatorClient.deleteApp();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown inventory failure.';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  });
}
