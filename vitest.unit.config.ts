import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'unit',
    environment: 'node',
    include: [
      'src/**/*.test.{ts,tsx}',
      'tests/unit/**/*.test.{ts,tsx}',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/security/**',
      'tests/security/08-billing-server-http.test.ts',
      'tests/security/09-redeem-voucher-integration.test.ts',
      'tests/security/11-rate-limiter-shared-store.test.ts',
      'tests/security/12-startup-rate-limit-guard.test.ts',
    ],
    reporters: ['verbose'],
  },
});
