# QHSE Pro

منصة متعددة المستأجرين (Multi-Tenant B2B SaaS & PWA) لإدارة الجودة والصحة والسلامة والبيئة مع عزل كامل بين المؤسسات والمواقع، ومحرك فوترة واشتراكات خلفي موثق عبر Firebase Admin SDK.

## التشغيل والنشر والتراجع (Operations & Runbook)

لإجراءات النشر الآمن لخدمة الفوترة (`server/billing`)، نشر قواعد `firestore.rules`، فحص الدخان بعد النشر، والتراجع الفوري عند الطوارئ، يُرجى الرجوع إلى الدليل التشغيلي المخصص لفريق التشغيل:

- **[دليل النشر والتراجع (Runbook)](docs/runbook-deploy-rollback.md)**
- **[ملف الفحص المحايد (Independent Audit)](QHSE_PRO_INDEPENDENT_AUDIT.md)**

### أوامر التحقق السريع قبل الإصدار (للمطورين)

```bash
node scripts/verify-deps.mjs
npx tsc -p tsconfig.server.json --noEmit
npm run test:billing:http
npm run test:security:emulator
```

ملاحظة: لا تُحفظ أي أسرار أو ملفات اعتماد (`service-account*.json` أو `.env`) داخل المستودع أو صورة Docker؛ تُمرَّر متغيرات الإنتاج (`ALLOWED_ORIGINS`، بيانات Redis المشترك، إلخ) عبر بيئة التشغيل فقط.
