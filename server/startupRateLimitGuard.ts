import type { RateLimitStore } from './billing/rateLimitStore.js';

export type RateLimitStoreMode = 'shared' | 'memory';

export interface StartupRateLimitGuardOptions {
  env?: NodeJS.ProcessEnv;
  rateLimitStore?: RateLimitStore;
  storeMode?: RateLimitStoreMode;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * يرفض إقلاع خادم الفوترة في الإنتاج عند تعدد الحاويات بدون مخزن Rate Limiter مشترك.
 */
export function assertProductionRateLimitStore(
  options: StartupRateLimitGuardOptions = {}
): RateLimitStoreMode {
  const env = options.env ?? process.env;
  const nodeEnv = (env.NODE_ENV ?? '').trim();
  const isProduction = nodeEnv === 'production';

  const explicitIsShared = (options.rateLimitStore as (RateLimitStore & { isShared?: boolean }) | undefined)?.isShared;
  const hasExplicitSharedStore =
    options.storeMode === 'shared' ||
    Boolean(options.rateLimitStore && explicitIsShared !== false);

  if (!isProduction) {
    return options.rateLimitStore && hasExplicitSharedStore ? 'shared' : 'memory';
  }

  const replicasFromEnv =
    parsePositiveInt(env.REPLICA_COUNT) ??
    parsePositiveInt(env.WEB_CONCURRENCY) ??
    parsePositiveInt(env.CLOUD_RUN_MAX_INSTANCES) ??
    parsePositiveInt(env.KUBERNETES_REPLICAS);

  const explicitSingleReplicaOverride =
    (env.ALLOW_SINGLE_REPLICA_IN_MEMORY ?? '').trim().toLowerCase() === 'true';

  const isMultiReplica =
    replicasFromEnv !== null ? replicasFromEnv > 1 : !explicitSingleReplicaOverride;

  if (!options.rateLimitStore && isMultiReplica) {
    throw new Error(
      'STARTUP_GUARD_FAILED: Refusing to start billing server in production with multi-replica/autoscaling posture without a shared RateLimitStore (e.g. Redis). Set REDIS_URL / shared store or explicitly opt in with ALLOW_SINGLE_REPLICA_IN_MEMORY=true only for a single pinned instance.'
    );
  }

  const isMemoryStore =
    options.storeMode === 'memory' || explicitIsShared === false;

  if (options.rateLimitStore && isMemoryStore && isMultiReplica) {
    throw new Error(
      'STARTUP_GUARD_FAILED: Refusing to start billing server in production with an in-memory RateLimitStore while multi-replica scaling is enabled.'
    );
  }

  return options.rateLimitStore && !isMemoryStore ? 'shared' : 'memory';
}
