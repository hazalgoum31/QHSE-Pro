import { describe, expect, it } from 'vitest';
import type { RateLimitStore } from '../../server/billing/rateLimitStore.js';
import {
  assertProductionAllowedOrigins,
  assertProductionRateLimitStore,
  createBillingServer,
} from '../../server/server.js';

function createMockSharedStore(): RateLimitStore & { isShared?: boolean } {
  return {
    isShared: true,
    async consume(_key: string, _windowMs: number, max: number) {
      return {
        allowed: true,
        remaining: max,
        retryAfterSec: 60,
      };
    },
  };
}

describe('assertProductionRateLimitStore startup guard', () => {
  it('rejects production startup without a shared store when REPLICA_COUNT > 1', () => {
    expect(() =>
      assertProductionRateLimitStore({
        env: {
          NODE_ENV: 'production',
          REPLICA_COUNT: '2',
        },
      })
    ).toThrow(/STARTUP_GUARD_FAILED/);
  });

  it('rejects production startup by default when replica count is unset and no single-replica override is set', () => {
    expect(() =>
      assertProductionRateLimitStore({
        env: {
          NODE_ENV: 'production',
        },
      })
    ).toThrow(/STARTUP_GUARD_FAILED/);
  });

  it('rejects explicit memory storeMode in production under multi-replica scaling', () => {
    expect(() =>
      assertProductionRateLimitStore({
        env: {
          NODE_ENV: 'production',
          CLOUD_RUN_MAX_INSTANCES: '4',
        },
        rateLimitStore: createMockSharedStore(),
        storeMode: 'memory',
      })
    ).toThrow(/STARTUP_GUARD_FAILED/);
  });

  it('allows production startup when a shared RateLimitStore is provided', () => {
    const mode = assertProductionRateLimitStore({
      env: {
        NODE_ENV: 'production',
        REPLICA_COUNT: '3',
      },
      rateLimitStore: createMockSharedStore(),
      storeMode: 'shared',
    });

    expect(mode).toBe('shared');
  });

  it('allows single-replica in-memory fallback only with explicit ALLOW_SINGLE_REPLICA_IN_MEMORY=true', () => {
    const mode = assertProductionRateLimitStore({
      env: {
        NODE_ENV: 'production',
        REPLICA_COUNT: '1',
        ALLOW_SINGLE_REPLICA_IN_MEMORY: 'true',
      },
    });

    expect(mode).toBe('memory');
  });

  it('allows non-production startup without a shared store', () => {
    const mode = assertProductionRateLimitStore({
      env: {
        NODE_ENV: 'test',
      },
    });

    expect(mode).toBe('memory');
  });
});

describe('assertProductionAllowedOrigins startup guard', () => {
  it('rejects empty, wildcard, and mixed-wildcard ALLOWED_ORIGINS in production', () => {
    for (const raw of ['', '*', 'https://qhse-pro.example.com,*']) {
      expect(() =>
        assertProductionAllowedOrigins({
          NODE_ENV: 'production',
          ALLOWED_ORIGINS: raw,
        })
      ).toThrow(/STARTUP_GUARD_FAILED/);
    }
  });

  it('rejects production createBillingServer boot without explicit ALLOWED_ORIGINS', () => {
    expect(() =>
      createBillingServer({
        env: {
          NODE_ENV: 'production',
          REPLICA_COUNT: '1',
          ALLOW_SINGLE_REPLICA_IN_MEMORY: 'true',
          ALLOWED_ORIGINS: '*',
        },
        verifyIdToken: async () => ({ uid: 'u1', email_verified: true }),
      })
    ).toThrow(/STARTUP_GUARD_FAILED/);
  });

  it('accepts explicit production allowlist and strips trailing slashes', () => {
    expect(
      assertProductionAllowedOrigins({
        NODE_ENV: 'production',
        ALLOWED_ORIGINS: ' https://qhse-pro.example.com/ , https://admin.qhse-pro.example.com/// ',
      })
    ).toEqual(['https://qhse-pro.example.com', 'https://admin.qhse-pro.example.com']);
  });
});
