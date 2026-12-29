import { createHash, randomUUID } from 'node:crypto';
import { FieldPath, Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { appendSystemAuditEvent } from './auditLog';
import { assertEmulatorOnly, ALLOWED_EMULATOR_PROJECT_ID } from './emulatorGuard';
import { assertAuthorized } from './iam';
import type {
  BackfillActor,
  InventoryEntry,
  InventoryPreviewHooks,
  InventorySnapshot,
  OrgSubscriptionPostImage,
  OrgSubscriptionPreImage,
} from './types';

export const BACKFILL_PREVIEWS_COLLECTION = 'backfillPreviews';

export class BackfillConsistencyError extends Error {
  public readonly driftDetails: string[];

  constructor(message: string, driftDetails: string[] = []) {
    super(message);
    this.name = 'BackfillConsistencyError';
    this.driftDetails = driftDetails;
  }
}

export function parseIsoDateToMillis(raw: unknown, endOfDayUtc: boolean): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split('-').map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
    const suffix = endOfDayUtc ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    return Date.parse(`${trimmed}${suffix}`);
  }

  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

export function extractTimestampMillis(val: unknown): number | null {
  if (!val) return null;
  if (val instanceof Timestamp) return val.toMillis();
  if (typeof (val as { toMillis?: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  return null;
}

export function buildPreImage(data: DocumentData): OrgSubscriptionPreImage {
  const startsTsMillis = extractTimestampMillis(data.subscriptionStartsAtTs);
  const expiresTsMillis = extractTimestampMillis(data.subscriptionExpiresAtTs);
  const version =
    typeof data.subscriptionBackfillVersion === 'number' ? data.subscriptionBackfillVersion : null;

  return {
    subscriptionStatus: String(data.subscriptionStatus ?? ''),
    subscriptionStartsAt: String(data.subscriptionStartsAt ?? ''),
    subscriptionExpiresAt: String(data.subscriptionExpiresAt ?? ''),
    plan: String(data.plan ?? ''),
    maxSites: typeof data.maxSites === 'number' ? data.maxSites : 0,
    annualPriceUsd: typeof data.annualPriceUsd === 'number' ? data.annualPriceUsd : null,
    lastVoucherCode: typeof data.lastVoucherCode === 'string' ? data.lastVoucherCode : null,
    subscriptionStartsAtTsMillis: startsTsMillis,
    subscriptionExpiresAtTsMillis: expiresTsMillis,
    subscriptionAccessUntilMillis: extractTimestampMillis(data.subscriptionAccessUntil),
    subscriptionBackfillVersion: version,
    hadSubscriptionStartsAtTs: 'subscriptionStartsAtTs' in data,
    hadSubscriptionExpiresAtTs: 'subscriptionExpiresAtTs' in data,
    hadSubscriptionBackfillVersion: 'subscriptionBackfillVersion' in data,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function computeFingerprint(preImage: OrgSubscriptionPreImage, docUpdateTimeMs: number | null): string {
  return createHash('sha256')
    .update(canonicalJson({ preImage, docUpdateTimeMs }))
    .digest('hex');
}

export function evaluateOrgInventoryEntry(
  orgId: string,
  data: DocumentData,
  docUpdateTimeMs: number | null
): InventoryEntry {
  const preImage = buildPreImage(data);
  const stateFingerprint = computeFingerprint(preImage, docUpdateTimeMs);

  const startMillis = parseIsoDateToMillis(data.subscriptionStartsAt, false);
  const expiryMillis = parseIsoDateToMillis(data.subscriptionExpiresAt, true);

  if (expiryMillis === null) {
    return {
      orgId,
      docUpdateTimeMs,
      stateFingerprint,
      eligible: false,
      skipReason: 'INVALID_SUBSCRIPTION_EXPIRY',
      preImage,
    };
  }

  if (startMillis === null) {
    return {
      orgId,
      docUpdateTimeMs,
      stateFingerprint,
      eligible: false,
      skipReason: 'INVALID_SUBSCRIPTION_START',
      preImage,
    };
  }

  const targetPostImage: OrgSubscriptionPostImage = {
    subscriptionStatus: preImage.subscriptionStatus,
    subscriptionStartsAt: preImage.subscriptionStartsAt,
    subscriptionExpiresAt: preImage.subscriptionExpiresAt,
    subscriptionStartsAtTsMillis: startMillis,
    subscriptionExpiresAtTsMillis: expiryMillis,
    subscriptionBackfillVersion: 1,
  };

  if (
    preImage.subscriptionBackfillVersion === 1 &&
    preImage.subscriptionExpiresAtTsMillis === targetPostImage.subscriptionExpiresAtTsMillis &&
    preImage.subscriptionStartsAtTsMillis === targetPostImage.subscriptionStartsAtTsMillis
  ) {
    return {
      orgId,
      docUpdateTimeMs,
      stateFingerprint,
      eligible: false,
      skipReason: 'ALREADY_BACKFILLED',
      preImage,
      postImage: targetPostImage,
    };
  }

  return {
    orgId,
    docUpdateTimeMs,
    stateFingerprint,
    eligible: true,
    preImage,
    postImage: targetPostImage,
  };
}

export function computeManifestHash(
  snapshotId: string,
  consistent: boolean,
  entries: InventoryEntry[]
): string {
  const sorted = [...entries].sort((a, b) => a.orgId.localeCompare(b.orgId));
  return createHash('sha256')
    .update(canonicalJson({ snapshotId, consistent, entries: sorted }))
    .digest('hex');
}

export function verifyManifestHash(snapshot: InventorySnapshot): boolean {
  const expected = computeManifestHash(snapshot.snapshotId, snapshot.consistent, snapshot.entries);
  return snapshot.manifestHash === expected;
}

async function scanOrganizationsPaginated(
  db: Firestore,
  pageSize: number,
  hooks?: InventoryPreviewHooks
): Promise<{ entries: InventoryEntry[]; pageCount: number }> {
  const entries: InventoryEntry[] = [];
  let lastDocId: string | null = null;
  let pageCount = 0;

  while (true) {
    let q = db.collection('organizations').orderBy(FieldPath.documentId()).limit(pageSize);
    if (lastDocId) {
      q = q.startAfter(lastDocId);
    }

    const snap = await q.get();
    if (snap.empty) {
      break;
    }

    const pageIds: string[] = [];
    for (const docSnap of snap.docs) {
      const updateTimeMs = docSnap.updateTime ? docSnap.updateTime.toMillis() : null;
      entries.push(evaluateOrgInventoryEntry(docSnap.id, docSnap.data(), updateTimeMs));
      pageIds.push(docSnap.id);
    }

    await hooks?.onAfterPageRead?.(pageCount, pageIds);
    pageCount += 1;
    lastDocId = snap.docs[snap.docs.length - 1].id;

    if (snap.docs.length < pageSize) {
      break;
    }
  }

  return { entries, pageCount };
}

/**
 * BF-02: Dual-pass deterministic paginated inventory with reconciliation check.
 * Detects additions, deletions, or mutations occurring during pagination so an
 * inconsistent report can NEVER be approved or executed.
 */
export async function createInventoryPreview(
  db: Firestore,
  actor: BackfillActor,
  options?: {
    pageSize?: number;
    auditRunId?: string;
    projectId?: string;
    hooks?: InventoryPreviewHooks;
  }
): Promise<InventorySnapshot> {
  assertEmulatorOnly(options?.projectId, db);
  assertAuthorized(actor, 'inventory:preview');

  const pageSize = Math.max(1, Math.min(500, options?.pageSize ?? 25));
  const snapshotId = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;

  // Pass 1: paginated read (hooks can inject concurrent mutations between pages)
  const pass1 = await scanOrganizationsPaginated(db, pageSize, options?.hooks);

  // Pass 2: full paginated reconciliation check immediately after Pass 1
  const pass2 = await scanOrganizationsPaginated(db, pageSize);

  const pass1Map = new Map(pass1.entries.map((e) => [e.orgId, e]));
  const pass2Map = new Map(pass2.entries.map((e) => [e.orgId, e]));

  const driftDetails: string[] = [];

  for (const [orgId, entry2] of pass2Map.entries()) {
    const entry1 = pass1Map.get(orgId);
    if (!entry1) {
      driftDetails.push(`DRIFT_ORG_ADDED:${orgId}`);
      continue;
    }
    if (entry1.stateFingerprint !== entry2.stateFingerprint) {
      driftDetails.push(`DRIFT_ORG_MUTATED:${orgId}`);
    }
  }

  for (const orgId of pass1Map.keys()) {
    if (!pass2Map.has(orgId)) {
      driftDetails.push(`DRIFT_ORG_REMOVED:${orgId}`);
    }
  }

  const consistent = driftDetails.length === 0;
  const driftDetected = !consistent;
  const sortedEntries = [...pass1.entries].sort((a, b) => a.orgId.localeCompare(b.orgId));
  const manifestHash = computeManifestHash(snapshotId, consistent, sortedEntries);

  const eligibleCount = sortedEntries.filter((e) => e.eligible).length;
  const skippedCount = sortedEntries.length - eligibleCount;

  const snapshot: InventorySnapshot = {
    snapshotId,
    manifestHash,
    pageSize,
    pageCount: pass1.pageCount,
    totalScanned: sortedEntries.length,
    eligibleCount,
    skippedCount,
    consistent,
    driftDetected,
    driftDetails,
    entries: sortedEntries,
    createdAtIso: new Date().toISOString(),
    createdBy: actor.actorId,
  };

  await db.collection(BACKFILL_PREVIEWS_COLLECTION).doc(snapshotId).create(snapshot);

  if (options?.auditRunId) {
    await appendSystemAuditEvent(db, {
      runId: options.auditRunId,
      eventType: consistent ? 'INVENTORY_PREVIEW_GENERATED' : 'INVENTORY_INCONSISTENT',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash,
      targetOrgIds: sortedEntries.map((e) => e.orgId),
      outcome: consistent ? 'CONSISTENT' : 'INCONSISTENT',
      details: {
        snapshotId,
        totalScanned: snapshot.totalScanned,
        eligibleCount,
        skippedCount,
        driftDetails,
      },
    });
  }

  return snapshot;
}

/**
 * BF-02 + IAM-01: Only MIGRATION_EXECUTOR can lock a verified consistent manifest.
 * Any inconsistent snapshot or tampered manifestHash is strictly rejected.
 */
export async function getStoredInventorySnapshot(
  db: Firestore,
  snapshotId: string
): Promise<InventorySnapshot> {
  assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID, db);
  const snap = await db.collection(BACKFILL_PREVIEWS_COLLECTION).doc(snapshotId).get();
  if (!snap.exists) {
    throw new BackfillConsistencyError(
      'MANIFEST_NOT_REGISTERED: Preview "' + snapshotId + '" was not created by the trusted inventory engine.',
      ['MANIFEST_NOT_REGISTERED']
    );
  }
  const stored = snap.data() as InventorySnapshot;
  if (!verifyManifestHash(stored)) {
    throw new BackfillConsistencyError(
      'STORED_MANIFEST_TAMPERED: Stored preview "' + snapshotId + '" failed its manifest hash check.',
      ['STORED_MANIFEST_TAMPERED']
    );
  }
  return stored;
}

/**
 * Only a preview persisted by the trusted inventory engine may be locked.
 * Caller-supplied entries are never used as the execution source.
 */
export async function assertAndLockConsistentManifest(
  db: Firestore,
  actor: BackfillActor,
  snapshot: InventorySnapshot,
  runId: string
): Promise<InventorySnapshot> {
  assertEmulatorOnly(ALLOWED_EMULATOR_PROJECT_ID, db);
  assertAuthorized(actor, 'manifest:lock');

  let stored: InventorySnapshot | null = null;
  try {
    stored = await getStoredInventorySnapshot(db, snapshot.snapshotId);
  } catch {
    // Rejected below; caller-supplied manifest data is never trusted.
  }

  if (
    !stored ||
    !verifyManifestHash(snapshot) ||
    snapshot.manifestHash !== stored.manifestHash
  ) {
    await appendSystemAuditEvent(db, {
      runId,
      eventType: 'INVENTORY_INCONSISTENT',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: snapshot.manifestHash,
      outcome: 'REJECTED_UNTRUSTED_OR_TAMPERED_MANIFEST',
      details: { snapshotId: snapshot.snapshotId },
    });
    throw new BackfillConsistencyError(
      'MANIFEST_NOT_TRUSTED: Caller payload does not match a valid server-persisted preview.',
      ['MANIFEST_NOT_TRUSTED']
    );
  }

  if (!stored.consistent || stored.driftDetected || stored.driftDetails.length > 0) {
    await appendSystemAuditEvent(db, {
      runId,
      eventType: 'INVENTORY_INCONSISTENT',
      actorId: actor.actorId,
      actorRole: actor.role,
      manifestHash: stored.manifestHash,
      outcome: 'REJECTED_INCONSISTENT_INVENTORY',
      details: { snapshotId: stored.snapshotId, driftDetails: stored.driftDetails },
    });
    throw new BackfillConsistencyError(
      'INVENTORY_INCONSISTENT: Snapshot "' + stored.snapshotId + '" detected drift (' +
        stored.driftDetails.join(', ') + ') and cannot be approved or executed.',
      stored.driftDetails
    );
  }

  await appendSystemAuditEvent(db, {
    runId,
    eventType: 'MANIFEST_LOCKED',
    actorId: actor.actorId,
    actorRole: actor.role,
    manifestHash: stored.manifestHash,
    targetOrgIds: stored.entries.filter((e) => e.eligible).map((e) => e.orgId),
    outcome: 'LOCKED',
    details: {
      snapshotId: stored.snapshotId,
      eligibleCount: stored.eligibleCount,
      skippedCount: stored.skippedCount,
    },
  });

  return stored;
}
