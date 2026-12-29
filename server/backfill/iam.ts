import type { BackfillActor, BackfillCapability, BackfillRole } from './types';

export class BackfillAuthorizationError extends Error {
  public readonly actorId: string;
  public readonly role: string;
  public readonly requiredCapability: BackfillCapability;

  constructor(actorId: string, role: string, requiredCapability: BackfillCapability, message: string) {
    super(message);
    this.name = 'BackfillAuthorizationError';
    this.actorId = actorId;
    this.role = role;
    this.requiredCapability = requiredCapability;
  }
}

/**
 * IAM-01 Least-Privilege & Separation-of-Duties Matrix:
 * - PREVIEW_READER: read-only inventory & dry-run preview ONLY
 * - MIGRATION_EXECUTOR: manifest lock, forward backfill execution, and recovery resume ONLY
 * - ROLLBACK_EXECUTOR: compare-before-restore rollback execution ONLY
 * - AUDIT_READER: read-only durable audit log inspection ONLY
 *
 * Notice: NO role has permission to mutate or delete durable audit logs.
 */
const ROLE_CAPABILITIES: Record<BackfillRole, ReadonlySet<BackfillCapability>> = {
  PREVIEW_READER: new Set<BackfillCapability>(['inventory:preview']),
  MIGRATION_EXECUTOR: new Set<BackfillCapability>([
    'manifest:lock',
    'migration:execute',
    'migration:resume',
  ]),
  ROLLBACK_EXECUTOR: new Set<BackfillCapability>(['rollback:execute']),
  AUDIT_READER: new Set<BackfillCapability>(['audit:read']),
};

export function hasCapability(role: BackfillRole, capability: BackfillCapability): boolean {
  const allowed = ROLE_CAPABILITIES[role];
  return Boolean(allowed && allowed.has(capability));
}

export function assertAuthorized(
  actor: BackfillActor | null | undefined,
  requiredCapability: BackfillCapability
): BackfillActor {
  if (!actor || typeof actor.actorId !== 'string' || actor.actorId.trim().length < 3) {
    throw new BackfillAuthorizationError(
      actor?.actorId ?? 'anonymous',
      actor?.role ?? 'NONE',
      requiredCapability,
      `UNAUTHORIZED_IDENTITY: Valid actor identity required for capability "${requiredCapability}".`
    );
  }

  const allowedSet = ROLE_CAPABILITIES[actor.role];
  if (!allowedSet || !allowedSet.has(requiredCapability)) {
    throw new BackfillAuthorizationError(
      actor.actorId,
      actor.role ?? 'UNKNOWN',
      requiredCapability,
      `PERMISSION_DENIED: Role "${actor.role}" is not authorized for "${requiredCapability}".`
    );
  }

  return actor;
}

export function getRoleCapabilities(role: BackfillRole): BackfillCapability[] {
  return Array.from(ROLE_CAPABILITIES[role] ?? []);
}
