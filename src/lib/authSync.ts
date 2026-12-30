const AUTH_CHANNEL_NAME = 'qhse_auth_sync';
const FALLBACK_STORAGE_KEY = 'qhse_auth_sync_event';

export type AuthSyncEventType = 'FORCE_SIGN_OUT' | 'MANUAL_SIGN_OUT';

export interface AuthSyncPayload {
  id: string;
  type: AuthSyncEventType;
  reason: string;
  at: number;
}

let channel: BroadcastChannel | null = null;
const seenEventIds = new Set<string>();
const MAX_SEEN_IDS = 32;

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || !('BroadcastChannel' in window)) {
    return null;
  }
  if (!channel) {
    channel = new BroadcastChannel(AUTH_CHANNEL_NAME);
  }
  return channel;
}

function generateEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function rememberEventId(id: string): boolean {
  if (seenEventIds.has(id)) return false;
  if (seenEventIds.size >= MAX_SEEN_IDS) {
    const oldest = seenEventIds.values().next().value;
    if (oldest) seenEventIds.delete(oldest);
  }
  seenEventIds.add(id);
  return true;
}

function createEventPayload(type: AuthSyncEventType, reason = ''): AuthSyncPayload {
  return {
    id: generateEventId(),
    type,
    reason,
    at: Date.now(),
  };
}

function isValidPayload(value: unknown): value is AuthSyncPayload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.type === 'FORCE_SIGN_OUT' || candidate.type === 'MANUAL_SIGN_OUT') &&
    typeof candidate.at === 'number'
  );
}

/**
 * Broadcasts a sign-out event to other open browser tabs of QHSE Pro.
 */
export function broadcastAuthEvent(type: AuthSyncEventType, reason = ''): void {
  if (typeof window === 'undefined') return;
  const payload = createEventPayload(type, reason);
  rememberEventId(payload.id);

  const bc = getChannel();
  if (bc) {
    try {
      bc.postMessage(payload);
    } catch {
      // Ignore closed or restricted BroadcastChannel errors
    }
  }

  try {
    localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(payload));
    localStorage.removeItem(FALLBACK_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted private browsing modes
  }
}

/**
 * Subscribes to cross-tab sign-out events with deduplication so each event
 * fires onForceSignOut at most once even when both BroadcastChannel and
 * localStorage storage events are delivered.
 */
export function subscribeAuthEvents(onForceSignOut: (reason: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};

  const handlePayload = (raw: unknown) => {
    if (!isValidPayload(raw)) return;
    if (typeof raw.id === 'string' && !rememberEventId(raw.id)) return;
    onForceSignOut(raw.reason || 'Signed out from another tab.');
  };

  const bc = getChannel();
  let bcListener: ((event: MessageEvent) => void) | null = null;
  if (bc) {
    bcListener = (event: MessageEvent) => handlePayload(event.data);
    bc.addEventListener('message', bcListener);
  }

  const storageListener = (event: StorageEvent) => {
    if (event.key !== FALLBACK_STORAGE_KEY || !event.newValue) return;
    try {
      handlePayload(JSON.parse(event.newValue));
    } catch {
      // Ignore malformed JSON payloads
    }
  };
  window.addEventListener('storage', storageListener);

  return () => {
    if (bc && bcListener) {
      bc.removeEventListener('message', bcListener);
    }
    window.removeEventListener('storage', storageListener);
  };
}
