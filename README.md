# QHSE Pro

منصة متعددة المستأجرين (Multi-Tenant B2B SaaS & PWA) لإدارة الجودة والصحة والسلامة والبيئة مع عزل كامل بين المؤسسات والمواقع، ومحرك فوترة واشتراكات خلفي موثق عبر Firebase Admin SDK.

## التشغيل والنشر والتراجع (Operations & Runbook)

## بيئة التطوير المحلية (Firebase Emulators)

التطبيق يتصل بقاعدة بيانات الإنتاج عبر `firebase-applet-config.json` افتراضياً.
للتطوير على نسخة محلية معزولة بالكامل (لا تلمس الإنتاج إطلاقاً):

```bash
# 1) شغّل المحاكيات (Auth + Firestore) مع حفظ البيانات بين الجلسات
npm run emulators

# 2) في نهاية أخرى، شغّل الواجهة في وضع الاتصال بالمحاكيات
npm run dev:local

# 3) (اختياري) عبّئ المحاكي ببيانات تجريبية اصطناعية
npm run seed:emulator
```

- واجهة إدارة المحاكي: http://127.0.0.1:4000 (تبويب Auth لإنشاء مستخدمي تجريبيين، تبويب Firestore لعرض البيانات).
- المحاكي يستخدم مشروعاً وهمياً `demo-qhse-dev`، ولا يمكنه الوصول لأي بيانات حقيقية.
- بيانات المحاكي تُحفظ في `emulator-data/` (مستثناة من المستودع) وتُستورد تلقائياً عند إعادة التشغيل.
- للبدء من قاعدة بيانات فارغة: `npm run emulators:fresh`.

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
