import type { DecodedIdToken } from 'firebase-admin/auth';
import { getEmulatorAdminAuth } from './emulatorGuard';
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

const verifiedActors = new WeakSet<object>();
const VALID_ROLES = new Set<BackfillRole>([
  'PREVIEW_READER',
  'MIGRATION_EXECUTOR',
  'ROLLBACK_EXECUTOR',
  'AUDIT_READER',
]);

const ROLE_CAPABILITIES: Record<BackfillRole, ReadonlySet<BackfillCapability>> = {
  PREVIEW_READER: new Set<BackfillCapability>(['inventory:preview']),
  MIGRATION_EXECUTOR: new Set<BackfillCapability>(['manifest:lock', 'migration:execute', 'migration:resume']),
  ROLLBACK_EXECUTOR: new Set<BackfillCapability>(['rollback:execute']),
  AUDIT_READER: new Set<BackfillCapability>(['audit:read']),
};

/**
 * Resolve a process-trusted actor only from a signed Firebase ID token.
 * qhseBackfillRole must be a server-issued custom claim; it must never come
 * from request data or a caller-created actor object.
 */
export async function resolveBackfillActor(idToken: string): Promise<BackfillActor> {
  if (typeof idToken !== 'string' || idToken.trim().length < 20) {
    throw new BackfillAuthorizationError('anonymous', 'UNVERIFIED', 'inventory:preview', 'A Firebase ID token is required.');
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await getEmulatorAdminAuth().verifyIdToken(idToken, true);
  } catch {
    throw new BackfillAuthorizationError(
      'anonymous',
      'UNVERIFIED',
      'inventory:preview',
      'Firebase ID token verification or revocation check failed.'
    );
  }

  const roleValue = decoded.qhseBackfillRole;
  if (
    typeof decoded.uid !== 'string' ||
    decoded.uid.trim().length < 3 ||
    decoded.email_verified !== true ||
    typeof roleValue !== 'string' ||
    !VALID_ROLES.has(roleValue as BackfillRole)
  ) {
    throw new BackfillAuthorizationError(
      typeof decoded.uid === 'string' ? decoded.uid : 'anonymous',
      'UNAUTHORIZED',
      'inventory:preview',
      'A verified email and server-issued qhseBackfillRole claim are required.'
    );
  }

  const actor: BackfillActor = Object.freeze({
    actorId: decoded.uid,
    role: roleValue as BackfillRole,
    ...(typeof decoded.email === 'string' ? { email: decoded.email } : {}),
  });
  verifiedActors.add(actor as object);
  return actor;
}

export function hasCapability(role: BackfillRole, capability: BackfillCapability): boolean {
  const allowed = ROLE_CAPABILITIES[role];
  return Boolean(allowed && allowed.has(capability));
}

export function assertAuthorized(
  actor: BackfillActor | null | undefined,
  requiredCapability: BackfillCapability
): BackfillActor {
  if (!actor || typeof actor !== 'object') {
    throw new BackfillAuthorizationError(
      'anonymous',
      'NONE',
      requiredCapability,
      'A process-verified Backfill actor is required.'
    );
  }
  if (!verifiedActors.has(actor as object)) {
    throw new BackfillAuthorizationError(
      typeof actor.actorId === 'string' ? actor.actorId : 'anonymous',
      typeof actor.role === 'string' ? actor.role : 'UNKNOWN',
      requiredCapability,
      'UNTRUSTED_ACTOR: Caller-supplied actor objects are rejected; verify a Firebase ID token first.'
    );
  }

  const allowedSet = ROLE_CAPABILITIES[actor.role];
  if (!allowedSet || !allowedSet.has(requiredCapability)) {
    throw new BackfillAuthorizationError(
      actor.actorId,
      actor.role ?? 'UNKNOWN',
      requiredCapability,
      'Role "' + actor.role + '" is not authorized for "' + requiredCapability + '".'
    );
  }
  return actor;
}

export function getRoleCapabilities(role: BackfillRole): BackfillCapability[] {
  return Array.from(ROLE_CAPABILITIES[role] ?? []);
}
