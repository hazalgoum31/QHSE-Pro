import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import {
  BillingError,
  createTrialOrganization,
  redeemSubscriptionVoucherAtomic,
  type VerifiedBillingCaller,
} from './subscriptionService.js';
import { createInMemoryRateLimitStore, type RateLimitStore } from './rateLimitStore.js';

export interface RateLimitRule {
  windowMs: number;
  max: number;
}

export interface BillingHttpDeps {
  db: Firestore;
  verifyIdToken: (idToken: string) => Promise<VerifiedBillingCaller>;
  allowedOrigins?: string[];
  rateLimitStore?: RateLimitStore;
  rateLimitPolicy?: {
    trials?: RateLimitRule;
    redeem?: RateLimitRule;
  };
  logger?: Pick<Console, 'error'>;
}

interface AuthedRequest extends Request {
  billingCaller?: VerifiedBillingCaller;
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{3,128}$/;

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const origins = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return Array.from(origins);
}

export function assertProductionAllowedOrigins(
  env: NodeJS.ProcessEnv,
  explicitOrigins?: string[]
): string[] {
  const rawEntries = (
    explicitOrigins !== undefined
      ? explicitOrigins
      : (env.ALLOWED_ORIGINS ?? '').split(',')
  )
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (
    env.NODE_ENV === 'production' &&
    (rawEntries.length === 0 || rawEntries.includes('*'))
  ) {
    throw new Error(
      'STARTUP_GUARD_FAILED: ALLOWED_ORIGINS must be an explicit allowlist in production.'
    );
  }

  const normalized = parseAllowedOrigins(rawEntries.join(','));
  if (env.NODE_ENV === 'production' && normalized.length === 0) {
    throw new Error(
      'STARTUP_GUARD_FAILED: ALLOWED_ORIGINS must be an explicit allowlist in production.'
    );
  }
  return normalized;
}

function mapBillingErrorStatus(code: BillingError['code']): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'EMAIL_NOT_VERIFIED':
    case 'PERMISSION_DENIED':
      return 403;
    case 'INVALID_INPUT':
      return 400;
    case 'ORG_NOT_FOUND':
    case 'VOUCHER_NOT_FOUND':
      return 404;
    case 'VOUCHER_ALREADY_USED':
    case 'USER_ALREADY_ASSIGNED':
      return 409;
  }
}

function extractBearerToken(headerValue: unknown): string | null {
  if (typeof headerValue !== 'string') return null;
  if (!headerValue.startsWith('Bearer ')) return null;
  const token = headerValue.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendJsonError(res: Response, status: number, error: string, message?: string): void {
  if (message) {
    res.status(status).json({ error, message });
    return;
  }
  res.status(status).json({ error });
}

/**
 * Pure Express app factory exposing QHSE Pro's privileged Admin SDK billing operations.
 * Does not bind a port on import so it can be mounted into a server entrypoint or tested directly.
 */
export function createBillingApp(deps: BillingHttpDeps): express.Express {
  const allowedOriginSet = new Set(
    (deps.allowedOrigins ?? parseAllowedOrigins(process.env.ALLOWED_ORIGINS))
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter((origin) => origin.length > 0 && origin !== '*')
  );
  const logError = deps.logger?.error?.bind(deps.logger) ?? console.error;
  const rateLimitStore = deps.rateLimitStore ?? createInMemoryRateLimitStore();
  const trialsRule: RateLimitRule = deps.rateLimitPolicy?.trials ?? {
    windowMs: 60_000,
    max: 5,
  };
  const redeemRule: RateLimitRule = deps.rateLimitPolicy?.redeem ?? {
    windowMs: 60_000,
    max: 10,
  };

  const app = express();
  app.disable('x-powered-by');

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Liveness/readiness probe stays independent of CORS restrictions and rate limits
  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const originHeader = req.headers.origin;
    const origin =
      typeof originHeader === 'string'
        ? originHeader.trim().replace(/\/+$/, '')
        : '';
    if (origin) {
      res.setHeader('Vary', 'Origin');
      if (!allowedOriginSet.has(origin)) {
        sendJsonError(res, 403, 'CORS_ORIGIN_FORBIDDEN');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      sendJsonError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
      return;
    }
    next(err);
  });

  app.get('/api/billing/health', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  async function requireAuthenticatedToken(
    req: AuthedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      sendJsonError(res, 401, 'UNAUTHENTICATED', 'Missing or malformed Bearer token.');
      return;
    }

    let caller: VerifiedBillingCaller;
    try {
      caller = await deps.verifyIdToken(token);
    } catch {
      sendJsonError(res, 401, 'UNAUTHENTICATED', 'Invalid or revoked authentication token.');
      return;
    }

    if (!caller || typeof caller.uid !== 'string' || caller.uid.trim().length === 0) {
      sendJsonError(res, 401, 'UNAUTHENTICATED', 'Invalid authentication identity.');
      return;
    }

    req.billingCaller = caller;
    next();
  }

  function requireVerifiedEmail(
    req: AuthedRequest,
    res: Response,
    next: NextFunction
  ): void {
    const caller = req.billingCaller;
    if (!caller || !caller.emailVerified || !caller.email || !caller.email.includes('@')) {
      sendJsonError(res, 403, 'EMAIL_NOT_VERIFIED', 'A verified email address is required.');
      return;
    }
    next();
  }

  function enforceRateLimit(scope: 'trials' | 'redeem', rule: RateLimitRule) {
    return async (req: AuthedRequest, res: Response, next: NextFunction): Promise<void> => {
      const uid = req.billingCaller?.uid;
      if (!uid) {
        sendJsonError(res, 401, 'UNAUTHENTICATED', 'Authentication is required.');
        return;
      }

      const key = `billing:${scope}:${uid}`;
      try {
        const decision = await rateLimitStore.consume(key, rule.windowMs, rule.max);
        res.setHeader('X-RateLimit-Limit', String(rule.max));
        res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
        if (!decision.allowed) {
          res.setHeader('Retry-After', String(decision.retryAfterSec));
          res.status(429).json({
            error: 'RATE_LIMITED',
            retryAfterSec: decision.retryAfterSec,
          });
          return;
        }
        next();
      } catch {
        logError(`[billing:${scope}] rate limit store unavailable`);
        sendJsonError(res, 503, 'SERVICE_UNAVAILABLE', 'Rate limiting service unavailable.');
      }
    };
  }

  const handleCreateTrial = async (req: AuthedRequest, res: Response) => {
    const caller = req.billingCaller!;
    if (!isPlainObject(req.body)) {
      sendJsonError(res, 400, 'INVALID_INPUT', 'Request body must be a JSON object.');
      return;
    }

    const { name, country, phone, expectedSites, acceptedTerms, orgId } = req.body;
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 140) {
      sendJsonError(res, 400, 'INVALID_INPUT', 'Organization name must be between 2 and 140 characters.');
      return;
    }
    if (acceptedTerms !== true) {
      sendJsonError(res, 400, 'INVALID_INPUT', 'Terms and Privacy Policy must be accepted.');
      return;
    }
    if (country !== undefined && typeof country !== 'string') {
      sendJsonError(res, 400, 'INVALID_INPUT', 'country must be a string.');
      return;
    }
    if (phone !== undefined && typeof phone !== 'string') {
      sendJsonError(res, 400, 'INVALID_INPUT', 'phone must be a string.');
      return;
    }
    if (expectedSites !== undefined && (typeof expectedSites !== 'number' || !Number.isFinite(expectedSites))) {
      sendJsonError(res, 400, 'INVALID_INPUT', 'expectedSites must be a finite number.');
      return;
    }
    if (orgId !== undefined && (typeof orgId !== 'string' || !VALID_ID_RE.test(orgId))) {
      sendJsonError(res, 400, 'INVALID_INPUT', 'Invalid orgId format.');
      return;
    }

    try {
      const result = await createTrialOrganization(deps.db, caller, {
        name,
        country,
        phone,
        expectedSites,
        acceptedTerms: true,
        orgId,
      });
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof BillingError) {
        sendJsonError(res, mapBillingErrorStatus(err.code), err.code, err.message);
        return;
      }
      logError('[billing:trials] unexpected error:', err instanceof Error ? err.message : 'unknown');
      sendJsonError(res, 500, 'INTERNAL_ERROR');
    }
  };

  app.post(
    '/api/billing/trials',
    requireAuthenticatedToken,
    enforceRateLimit('trials', trialsRule),
    requireVerifiedEmail,
    handleCreateTrial
  );

  app.post(
    '/api/billing/trial',
    requireAuthenticatedToken,
    enforceRateLimit('trials', trialsRule),
    requireVerifiedEmail,
    handleCreateTrial
  );

  app.post(
    '/api/billing/vouchers/redeem',
    requireAuthenticatedToken,
    enforceRateLimit('redeem', redeemRule),
    requireVerifiedEmail,
    async (req: AuthedRequest, res: Response) => {
      const caller = req.billingCaller!;
      if (!isPlainObject(req.body)) {
        sendJsonError(res, 400, 'INVALID_INPUT', 'Request body must be a JSON object.');
        return;
      }

      const { orgId, rawCode } = req.body;
      if (typeof orgId !== 'string' || !VALID_ID_RE.test(orgId.trim())) {
        sendJsonError(res, 400, 'INVALID_INPUT', 'Invalid orgId.');
        return;
      }
      if (typeof rawCode !== 'string' || rawCode.trim().length < 4 || rawCode.trim().length > 64) {
        sendJsonError(res, 400, 'INVALID_INPUT', 'Invalid voucher code format.');
        return;
      }

      try {
        const result = await redeemSubscriptionVoucherAtomic(deps.db, caller, {
          orgId: orgId.trim(),
          rawCode: rawCode.trim(),
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof BillingError) {
          sendJsonError(res, mapBillingErrorStatus(err.code), err.code, err.message);
          return;
        }
        logError('[billing:redeem] unexpected error:', err instanceof Error ? err.message : 'unknown');
        sendJsonError(res, 500, 'INTERNAL_ERROR');
      }
    }
  );

  app.use((_req: Request, res: Response) => {
    sendJsonError(res, 404, 'NOT_FOUND');
  });

  return app;
}
