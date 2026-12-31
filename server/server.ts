import type { Express } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  assertProductionAllowedOrigins,
  createBillingApp,
  type RateLimitRule,
} from './billing/httpApp.js';
import type { RateLimitStore } from './billing/rateLimitStore.js';
import type { VerifiedBillingCaller } from './billing/subscriptionService.js';
import {
  assertProductionRateLimitStore,
  type RateLimitStoreMode,
} from './startupRateLimitGuard.js';

export {
  assertProductionAllowedOrigins,
  assertProductionRateLimitStore,
  type RateLimitStoreMode,
};

export interface DecodedTokenLike {
  uid: string;
  email?: string;
  email_verified?: boolean;
  emailVerified?: boolean;
  name?: string;
  displayName?: string;
}

export interface BillingServerOptions {
  db?: Firestore;
  env?: NodeJS.ProcessEnv;
  allowedOrigins?: string[];
  rateLimitStore?: RateLimitStore;
  storeMode?: RateLimitStoreMode;
  rateLimitStoreMode?: RateLimitStoreMode;
  rateLimitConfig?: RateLimitRule;
  verifyIdToken?: (idToken: string) => Promise<DecodedTokenLike>;
  logger?: Pick<Console, 'error'>;
}

function getDefaultFirebaseApp(env: NodeJS.ProcessEnv) {
  if (getApps().length > 0) {
    return getApp();
  }
  const projectId = env.FIREBASE_PROJECT_ID || env.GCLOUD_PROJECT || undefined;
  return projectId ? initializeApp({ projectId }) : initializeApp();
}

function normalizeCaller(decoded: DecodedTokenLike): VerifiedBillingCaller {
  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : '',
    emailVerified: Boolean(decoded.emailVerified ?? decoded.email_verified),
    displayName: decoded.displayName ?? decoded.name,
  };
}

/**
 * Factory creating the QHSE Pro billing Express server with production startup guard,
 * shared rate-limit store support, exact CORS allowlist enforcement, Firebase ID token
 * verification (with revocation check by default), and an exempt /healthz probe.
 * Does not bind a listening port on import.
 */
export function createBillingServer(options: BillingServerOptions = {}): Express {
  const env = options.env ?? process.env;
  const requestedStoreMode = options.storeMode ?? options.rateLimitStoreMode;

  assertProductionRateLimitStore({
    env,
    rateLimitStore: options.rateLimitStore,
    storeMode: requestedStoreMode,
  });

  const allowedOrigins = assertProductionAllowedOrigins(
    env,
    options.allowedOrigins
  );

  const sharedRule = options.rateLimitConfig;

  const db =
    options.db ??
    (() => {
      if (!options.verifyIdToken) {
        const app = getDefaultFirebaseApp(env);
        const databaseId = (env.FIRESTORE_DATABASE_ID ?? '').trim();
        return databaseId ? getFirestore(app, databaseId) : getFirestore(app);
      }
      return {} as Firestore;
    })();

  const verifyIdToken =
    options.verifyIdToken ??
    (async (idToken: string): Promise<DecodedTokenLike> => {
      const app = getDefaultFirebaseApp(env);
      const decoded = await getAuth(app).verifyIdToken(idToken, true);
      return {
        uid: decoded.uid,
        email: decoded.email,
        email_verified: decoded.email_verified,
        name: typeof decoded.name === 'string' ? decoded.name : undefined,
      };
    });

  return createBillingApp({
    db,
    allowedOrigins,
    rateLimitStore: options.rateLimitStore,
    rateLimitPolicy: sharedRule
      ? {
          trials: sharedRule,
          redeem: sharedRule,
        }
      : undefined,
    verifyIdToken: async (idToken: string) => {
      const decoded = await verifyIdToken(idToken);
      return normalizeCaller(decoded);
    },
    logger: options.logger,
  });
}

export function startBillingServer(
  options: {
    port?: number;
    rateLimitStore?: RateLimitStore;
    storeMode?: RateLimitStoreMode;
  } = {}
): void {
  const effectiveStoreMode = assertProductionRateLimitStore({
    env: process.env,
    ...(options.rateLimitStore ? { rateLimitStore: options.rateLimitStore } : {}),
    ...(options.storeMode ? { storeMode: options.storeMode } : {}),
  });

  const app = createBillingServer({
    ...(options.rateLimitStore ? { rateLimitStore: options.rateLimitStore } : {}),
    storeMode: effectiveStoreMode,
  });

  const rawPort = options.port ?? Number(process.env.PORT || 8080);
  const port =
    Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 8080;

  const server = app.listen(port, () => {
    console.log(
      JSON.stringify({
        event: 'billing_server_started',
        port,
        rateLimitStoreMode: effectiveStoreMode,
      })
    );
  });

  const shutdown = (signal: string) => {
    console.log(JSON.stringify({ event: 'billing_server_shutdown', signal }));
    server.close(() => process.exit(0));
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

// التشغيل المباشر فقط عند استدعاء الملف كمدخل رئيسي
const isDirectEntry =
  typeof process.argv[1] === 'string' && process.argv[1].endsWith('server.js');

if (isDirectEntry) {
  startBillingServer();
}
