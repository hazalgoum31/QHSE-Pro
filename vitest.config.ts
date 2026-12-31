import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'firestore-emulator',
    environment: 'node',
    include: ['tests/security/**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/security/08-billing-server-http.test.ts',
      'tests/security/09-redeem-voucher-integration.test.ts',
      'tests/security/11-rate-limiter-shared-store.test.ts',
      'tests/security/12-startup-rate-limit-guard.test.ts',
    ],
    // تشغيل ملفات الاختبار بالتسلسل لتجنب تعارض clearFirestore/clearEmulatorFirestore
    fileParallelism: false,
    // مهلة أعلى لتهيئة RulesTestEnvironment ومعاملات التزامن أمام المحاكي
    testTimeout: 30000,
    hookTimeout: 30000,
    reporters: ['verbose'],
  },
});
