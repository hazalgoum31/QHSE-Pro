import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'billing-http',
    environment: 'node',
    include: [
      'tests/security/08-billing-server-http.test.ts',
      'tests/security/09-redeem-voucher-integration.test.ts',
      'tests/security/11-rate-limiter-shared-store.test.ts',
      'tests/security/12-startup-rate-limit-guard.test.ts',
    ],
    // تشغيل تسلسلي لتفادي تعارض الموانئ أو vi.mock بين ملفات HTTP
    fileParallelism: false,
    testTimeout: 15000,
    reporters: ['verbose'],
  },
});
