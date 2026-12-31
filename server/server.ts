import type { Express } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import {
  createBillingApp,
  parseAllowedOrigins,
  type RateLimitRule,
} from './billing/httpApp';
import type { RateLimitStore } from './billing/rateLimitStore';
import type { VerifiedBillingCaller } from './billing/subscriptionService';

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
  allowedOrigins?: string[];
  rateLimitStore?: RateLimitStore;
  rateLimitConfig?: RateLimitRule;
  verifyIdToken: (idToken: string) => Promise<DecodedTokenLike>;
  logger?: Pick<Console, 'error'>;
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
 * Factory creating the QHSE Pro billing Express server with shared rate-limit store support,
 * exact CORS allowlist enforcement, Firebase ID token verification, and an exempt /healthz probe.
 * Does not bind a listening port on import.
 */
export function createBillingServer(options: BillingServerOptions): Express {
  const allowedOrigins =
    options.allowedOrigins ?? parseAllowedOrigins(process.env.ALLOWED_ORIGINS);

  const sharedRule = options.rateLimitConfig;
  const db = options.db ?? ({} as Firestore);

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
      const decoded = await options.verifyIdToken(idToken);
      return normalizeCaller(decoded);
    },
    logger: options.logger,
  });
}
