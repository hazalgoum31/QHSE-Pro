import type { Timestamp, Transaction } from 'firebase-admin/firestore';

export type BackfillRole =
  | 'PREVIEW_READER'
  | 'MIGRATION_EXECUTOR'
  | 'ROLLBACK_EXECUTOR'
  | 'AUDIT_READER';

export type BackfillCapability =
  | 'inventory:preview'
  | 'manifest:lock'
  | 'migration:execute'
  | 'migration:resume'
  | 'rollback:execute'
  | 'audit:read';

export interface BackfillActor {
  actorId: string;
  role: BackfillRole;
  email?: string;
}

export interface OrgSubscriptionPreImage {
  subscriptionStatus: string;
  subscriptionStartsAt: string;
  subscriptionExpiresAt: string;
  plan: string;
  maxSites: number;
  annualPriceUsd: number | null;
  lastVoucherCode: string | null;
  subscriptionStartsAtTsMillis: number | null;
  subscriptionExpiresAtTsMillis: number | null;
  subscriptionAccessUntilMillis: number | null;
  subscriptionBackfillVersion: number | null;
  hadSubscriptionStartsAtTs: boolean;
  hadSubscriptionExpiresAtTs: boolean;
  hadSubscriptionBackfillVersion: boolean;
}

export interface OrgSubscriptionPostImage {
  subscriptionStatus: string;
  subscriptionStartsAt: string;
  subscriptionExpiresAt: string;
  subscriptionStartsAtTsMillis: number;
  subscriptionExpiresAtTsMillis: number;
  subscriptionBackfillVersion: number;
}

export type IneligibleReason =
  | 'ALREADY_BACKFILLED'
  | 'INVALID_SUBSCRIPTION_EXPIRY'
  | 'INVALID_SUBSCRIPTION_START';

export interface InventoryEntry {
  orgId: string;
  docUpdateTimeMs: number | null;
  stateFingerprint: string;
  eligible: boolean;
  skipReason?: IneligibleReason;
  preImage: OrgSubscriptionPreImage;
  postImage?: OrgSubscriptionPostImage;
}

export interface InventorySnapshot {
  snapshotId: string;
  manifestHash: string;
  pageSize: number;
  pageCount: number;
  totalScanned: number;
  eligibleCount: number;
  skippedCount: number;
  consistent: boolean;
  driftDetected: boolean;
  driftDetails: string[];
  entries: InventoryEntry[];
  createdAtIso: string;
  createdBy: string;
}

export interface InventoryPreviewHooks {
  onAfterPageRead?: (pageIndex: number, orgIdsInPage: string[]) => Promise<void> | void;
}

export type BackfillRunStatus =
  | 'PLANNED'
  | 'RUNNING'
  | 'STOPPED'
  | 'FAILED'
  | 'COMPLETED'
  | 'ROLLED_BACK'
  | 'ROLLING_BACK'
  | 'ROLLBACK_COMPLETED'
  | 'ROLLBACK_PARTIAL';

export type BackfillStopReason =
  | 'CONFLICT_DETECTED'
  | 'UNEXPECTED_CHANGE'
  | 'INVENTORY_INCONSISTENT'
  | 'FAILURE_THRESHOLD_EXCEEDED'
  | 'MANUAL_ABORT';

export type BackfillExecutionStatus =
  | 'APPLIED'
  | 'SKIPPED_IDEMPOTENT'
  | 'SKIPPED_INELIGIBLE'
  | 'CONFLICT'
  | 'FAILED'
  | 'ROLLED_BACK';

export interface BackfillExecutionItem {
  runId: string;
  orgId: string;
  manifestHash: string;
  status: BackfillExecutionStatus;
  preImage: OrgSubscriptionPreImage;
  postImage?: OrgSubscriptionPostImage;
  expectedDocUpdateTimeMs: number | null;
  errorMessage?: string;
  appliedAtIso?: string;
  appliedBy?: string;
  rolledBackAtIso?: string;
  rollbackRunId?: string;
  rollbackBy?: string;
  rollbackOutcome?: RollbackOutcome;
}

export interface StopPolicyConfig {
  maxConflicts: number;
  maxFailures: number;
  stopOnUnexpectedChange: boolean;
  batchSize: number;
}

export interface RunStateTransition {
  fromStatus: BackfillRunStatus | 'NONE';
  toStatus: BackfillRunStatus;
  reason?: string;
  actorId: string;
  actorRole: BackfillRole;
  timestampIso: string;
}

export type RunLockMode = 'BACKFILL' | 'ROLLBACK';
export type RunLockStatus = 'ACTIVE' | 'EXPIRED' | 'RELEASED';

export interface BackfillRunLock {
  ownerId: string;
  actorId: string;
  mode: RunLockMode;
  status: RunLockStatus;
  fencingToken: number;
  acquiredAt: Timestamp;
  heartbeatAt: Timestamp;
  leaseExpiresAt: Timestamp;
  releasedAt?: Timestamp;
}

export interface BackfillRunRecord {
  runId: string;
  manifestHash: string;
  snapshotId: string;
  status: BackfillRunStatus;
  stopReason?: BackfillStopReason;
  stoppedAtOrgId?: string;
  actorId: string;
  actorRole: BackfillRole;
  totalEligible: number;
  appliedCount: number;
  skippedIdempotentCount: number;
  conflictCount: number;
  failedCount: number;
  processedOrgIds: string[];
  stateHistory: RunStateTransition[];
  createdAtIso: string;
  updatedAtIso: string;
  /** Highest fencing token ever issued for this run; never decreases or resets. */
  fencingToken?: number;
  /** Current or most recently released execution lock. The record is retained for monotonic fencing. */
  lock?: BackfillRunLock;
}

export interface ExecutionHooks {
  beforeOrgTransactionCommit?: (orgId: string, tx: Transaction) => Promise<void> | void;
  beforeBatchStart?: (batchIndex: number, orgIds: string[]) => Promise<void> | void;
  onSimulateOrgFailure?: (orgId: string) => Promise<void> | void;
}

export interface ExecuteBackfillResult {
  runId: string;
  manifestHash: string;
  status: BackfillRunStatus;
  stopReason?: BackfillStopReason;
  stoppedAtOrgId?: string;
  alreadyCompleted: boolean;
  appliedOrgIds: string[];
  skippedIdempotentOrgIds: string[];
  conflictedOrgIds: string[];
  failedOrgIds: string[];
  untouchedOrgIds: string[];
}

export type RollbackOutcome =
  | 'RESTORE_ORIGINAL'
  | 'NOT_APPLIED'
  | 'ALREADY_RESTORED'
  | 'CONFLICT';

export interface RollbackItemResult {
  orgId: string;
  outcome: RollbackOutcome;
  reason?: string;
}

export interface ExecuteRollbackResult {
  runId: string;
  rollbackRunId: string;
  results: RollbackItemResult[];
  restoredCount: number;
  notAppliedCount: number;
  alreadyRestoredCount: number;
  conflictCount: number;
}

export type AuditEventType =
  | 'INVENTORY_PREVIEW_GENERATED'
  | 'INVENTORY_INCONSISTENT'
  | 'MANIFEST_LOCKED'
  | 'RUN_STARTED'
  | 'ORG_APPLIED'
  | 'ORG_SKIPPED_IDEMPOTENT'
  | 'ORG_CONFLICT'
  | 'ORG_FAILED'
  | 'RUN_STOPPED'
  | 'RUN_RESUMED'
  | 'RUN_COMPLETED'
  | 'RUN_LOCK_ACQUIRED'
  | 'RUN_LOCK_RENEWED'
  | 'RUN_LOCK_RELEASED'
  | 'RUN_LOCK_TAKEN_OVER'
  | 'ROLLBACK_STARTED'
  | 'ROLLBACK_RESUMED'
  | 'ROLLBACK_RESTORE_ORIGINAL'
  | 'ROLLBACK_NOT_APPLIED'
  | 'ROLLBACK_ALREADY_RESTORED'
  | 'ROLLBACK_CONFLICT'
  | 'ROLLBACK_COMPLETED'
  | 'ROLLBACK_PARTIAL'
  | 'UNAUTHORIZED_ATTEMPT'
  | 'AUDIT_TAMPER_ATTEMPT';

export interface DurableAuditEvent {
  eventId: string;
  runId: string;
  eventType: AuditEventType;
  actorId: string;
  actorRole: BackfillRole | 'UNAUTHORIZED';
  timestampIso: string;
  manifestHash: string;
  orgId?: string;
  targetOrgIds?: string[];
  outcome: string;
  details?: Record<string, unknown>;
  createdAt?: Timestamp;
}
