import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/security/**/*.test.ts'],
    exclude: [
      'tests/security/08-billing-server-http.test.ts',
      'tests/security/09-redeem-voucher-integration.test.ts',
      'tests/security/11-rate-limiter-shared-store.test.ts',
    ],
    environment: 'node',
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
  },
});
