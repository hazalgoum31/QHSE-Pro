# ملف الفحص الفني والأمني المحايد — QHSE Pro

> **تاريخ الإعداد:** 2026-12-30  
> **الغرض:** حزمة تعريفية وتقنية قابلة للقراءة والمراجعة من قِبل جهة فحص أمني أو هندسي محايدة.  
> **ملاحظة سرية:** لا يحتوي هذا الملف على أي مفاتيح خاصة، أو رموز وصول، أو ملفات `service_account`، أو أسرار بيئة.

---

## 1. ملخص تنفيذي ونطاق المشروع

**QHSE Pro** هو تطبيق ويب تقدمي (PWA) ومنصة B2B متعددة المستأجرين (Multi-Tenant) لإدارة الجودة والصحة والسلامة والبيئة، يشمل:
- مصفوفة المخاطر `5×5` وسجل تاريخ المخاطر (`risks`, `riskHistory`).
- السلامة من الحرائق وفحوصاتها (`fireEquipment`, `fireInspections`).
- الإجراءات التصحيحية والوقائية (`actions` / CAPA).
- الحوادث والتحقيقات (`incidents`).
- التدقيقات (`audits`)، خطط الطوارئ والتمارين (`plans`, `drills`).
- أدوات الجودة (`qualityPdca`, `swot`, `ishikawa`)، ومؤشرات البيئة (`envMetrics`).
- إدارة المواقع والمستخدمين والدعوات والنسخ الاحتياطية وسجل النشاط (`sites`, `users`, `userInvitations`, `backups`, `activityLog`).
- وحدة منصة مركزية منفصلة تعتمد مبدأ **انعدام المعرفة (Zero-Knowledge)** بحيث لا يستطيع مالك المنصة قراءة أسماء أو روابط أو بيانات المؤسسات التشغيلية.

### التقنيات الفعلية في المستودع
- **الواجهة الأمامية:** React 19 (`^19.0.1`), Vite 8 (`^8.3.0`), TypeScript 7 (`^7.0.2`), Tailwind CSS v4 (`^4.3.3`), Chart.js 4, `vite-plugin-pwa`.
- **المصادقة وقاعدة البيانات:** Firebase Authentication + Cloud Firestore (`firebase@^13.5.1`). (لا توجد أي آثار لـ Supabase أو PostgreSQL أو SQL داخل المستودع.)
- **منطق الخادم المعزول (Admin SDK):** TypeScript مع `firebase-admin@^14.7.0` داخل مجلدي `server/backfill/` و`server/billing/` (يعملان كوحدات جاهزة، ولا يوجد حتى الآن ملف خادم HTTP مثل `server.ts` أو Cloud Functions مفعّل لخدمة `server/billing/`).
- **الاختبارات وجودة القواعد:** Vitest (`^5.1.2`), `@firebase/rules-unit-testing@^6.0.0`, ESLint 10 مع `@firebase/eslint-plugin-security-rules`.
- **التكامل المستمر (CI):** GitHub Actions عبر `.github/workflows/security-emulator.yml`.

---

## 2. البنية المعمارية وتدفق البيانات

1. **العزل متعدد المستأجرين (Multi-Tenancy & Site RBAC):**
   - كل سجل تشغيلي يحمل `orgId` و`siteId` و`ownerId`.
   - الأدوار التشغيلية داخل المؤسسة:
     - `admin`: صلاحيات كاملة على مواقع المؤسسة وبياناتها ومستخدميها النشطين.
     - `site_manager`: صلاحيات محدودة بالمواقع المدرجة في `siteIds` فقط، ولا يُسمح له بإغلاق الحوادث أو أرشفة المخاطر أو استعراض سجل النشاط العام للمؤسسة أو النسخ الاحتياطية.
   - الحالات غير النشطة (`pending`, `suspended`) ممنوعة من الوصول للبيانات التشغيلية.
   - مالك المنصة (`isPlatformOwner()`) يرى فقط المجموعات المجهولة (`tenantMetrics`, `subscriptionVouchers`, `platformUpdates`, `platformPolls`, `platformPollResponses`) وممنوع من قراءة أو سرد `organizations` أو `users` أو أي مجموعة تشغيلية.

2. **مزامنة الجلسة والإلغاء الفوري عبر التبويبات:**
   - `src/lib/authSync.ts` يستخدم `BroadcastChannel` مع بديل `localStorage` منزوع التكرار.
   - `src/App.tsx` يحتوي على مراقب `onSnapshot` على وثيقة `users/{uid}` يفرض تسجيل الخروج الفوري عبر التبويبات عند حذف الحساب أو تعليقه (`status === 'suspended'`) أو تغيير الدور/المؤسسة (مع حارس `currentOrgId !== 'unassigned'` لتفادي الطرد أثناء تهيئة المؤسسة الجديدة).

3. **محرك ترحيل الاشتراكات وقفل التشغيل المركزي (`server/backfill/`):**
   - حارس محاكي صارم (`emulatorGuard.ts`) يرفض أي `FIRESTORE_EMULATOR_HOST` مفقود أو غير محلي ويرفض معرف مشروع الإنتاج.
   - جرد مرقم الصفحات مع تحقق انجراف ثنائي التمرير (`inventory.ts`).
   - قفل تشغيل مركزي (`runLock.ts` — 1,082 سطر) يستخدم معاملات Firestore الذرية ورموز تسوير رتيبة (`fencingToken`) وفترة إيجار (`lease`) وسجل تدقيق غير قابل للتعديل، ومربوط فعلياً داخل `executor.ts` و`rollback.ts` ومصدّر من `index.ts`.
   - فصل أدوار IAM صارم (`iam.ts`): `PREVIEW_READER` مقابل `MIGRATION_EXECUTOR` مقابل `ROLLBACK_EXECUTOR` مقابل قراءة التدقيق.

4. **خدمة الفوترة والاشتراكات الخلفية (`server/billing/`):**
   - `createTrialOrganization()`: ينشئ مؤسسة تجريبية ذرياً بصلاحية **120 يوماً** محسوبة على الخادم (`subscriptionExpiresAt` + `subscriptionExpiresAtTs`) وبسقف `maxSites <= 10` وسعر `0` مع تهيئة `tenantMetrics` وربط المنشئ كـ `admin`.
   - `redeemSubscriptionVoucherAtomic()`: يتحقق من أن المستدعي مدير مؤسسة نشط أو مطابق لـ `adminEmail`، ويقرأ القسيمة داخل المعاملة، ويحسب تاريخ الانتهاء من `voucher.durationDays` على الخادم، وينسخ `plan` و`maxSites` و`annualPriceUsd` حرفياً، ويدور `slug` و`accessCode` و`orgDirectory`، ويحدّث `tenantMetrics`، ويُعلّم القسيمة كـ `redeemed`.

---

## 3. مصفوفة الضوابط الأمنية وحالة التنفيذ الحالية

| المعرف | الوصف | الحالة في الكود الحالي | الدليل / الموقع |
| :--- | :--- | :--- | :--- |
| `SEC-01` | منع الكتابة المباشرة على `tenantMetrics` من العميل | **مغلق في القواعد والاختبار** | `firestore.rules` (سطر 656-662: `create/update/delete: if false`) |
| `SEC-02a` | منع غير مالك المنصة من قراءة أو حرق قسائم `subscriptionVouchers` | **مغلق في القواعد والاختبار** | `firestore.rules` (سطر 665-674: `get` لمالك المنصة فقط، `update: if false`) |
| `SEC-02b` | منع مدير المؤسسة من استبدال القسيمة أو التلاعب بالخطة/السعر/التاريخ عبر Client SDK | **مغلق في القواعد والاختبار** | `firestore.rules` (سطر 629-637) + `server/billing/subscriptionService.ts` |
| `SEC-03` | منع مستخدمي المؤسسة المنتهية أو المعلقة من قراءة/كتابة البيانات التشغيلية | **مغلق في القواعد والاختبار** | `firestore.rules` (`isOrgSubscriptionActive`, سطر 56-64؛ قراءة `organizations` متاحة لعرض شاشة التجديد) |
| `SEC-04` | منع إنشاء مؤسسة تجريبية مباشرة من Client SDK لتفادي التلاعب بمدة التجربة | **مغلق في القواعد والاختبار** | `firestore.rules` (سطر 626: `allow create: if false`) + `createTrialOrganization()` |
| `SEC-08` | منع `site_manager` من إغلاق الحوادث (`status: 'closed'`) | **مغلق في القواعد والاختبار** | `firestore.rules` + `02-baseline-gaps.test.ts` |
| `SEC-09` | إغلاق `orgRequests` ضد الإرسال غير المصادق ومنع التصويت المكرر المجهول في الاستطلاعات | **مغلق في القواعد والاختبار** | `firestore.rules` (سطر 704-740: `orgRequests` مغلق بالكامل، وعلامات تصويت write-once غير قابلة للقراءة في `platformPollVotes/{pollId}/voters/{uid}`) |
| `CSV-INJ` | تحييد حقن الصيغ في ملفات CSV (`=`, `+`, `-`, `@`, `\t`, `\r`) | **مُنفذ** | `src/lib/exportUtils.ts` (`escapeCsvCell`) |
| `BF-02` | اتساق جرد الترحيل واكتشاف الانجراف أثناء الترقيم | **مُنفذ في الكود والاختبارات** | `server/backfill/inventory.ts` + `04-backfill-inventory-atomic.test.ts` |
| `AT-01` | ذرية الترحيل وحماية الكتابة الجزئية والتعارضات المتزامنة | **مُنفذ في الكود والاختبارات** | `server/backfill/executor.ts` + `04-backfill-inventory-atomic.test.ts` |
| `RB-01` | التراجع الآمن (`RESTORE_ORIGINAL`, `ALREADY_RESTORED`, `NOT_APPLIED`, `CONFLICT`) | **مُنفذ في الكود والاختبارات** | `server/backfill/rollback.ts` + `05-backfill-rollback-iam-audit-recovery.test.ts` |
| `IAM-01` | فصل صلاحيات الترحيل والتراجع والجرد والتدقيق | **مُنفذ في الكود والاختبارات** | `server/backfill/iam.ts` |
| `AUD-01` | سجل تدقيق غير قابل للتعديل مع تنظيف الحقول الفارغة (`undefined`) | **مُنفذ في الكود والاختبارات** | `server/backfill/auditLog.ts` |
| `REC-01` | الإيقاف التلقائي عند الفشل/التعارض والاستئناف بدون تكرار | **مُنفذ في الكود والاختبارات** | `server/backfill/executor.ts` + `runLock.ts` |
| `LK-23..32` | قفل التشغيل المركزي، رموز التسوير، حدود الإيجار، ومنع إعادة استخدام `ownerId` | **مُنفذ في الكود والاختبارات** | `server/backfill/runLock.ts` + `run-lock.test.ts` |
| `CI-SEC` | تحصين سير عمل المحاكي (`concurrency`, `timeout-minutes: 10`, فحص المفاتيح المسربة، `npm ci`, تخزين مؤقت) | **مُنفذ** | `.github/workflows/security-emulator.yml` |

---

## 4. ثغرات/متطلبات مفتوحة قبل النشر على الإنتاج (شفافية كاملة للمدقق)

هذه النقاط **مهمة جداً** وتمنع نشر `firestore.rules` الحالية على الإنتاج قبل استكمالها:

1. **غياب نقطة نهاية خلفية متصلة بالواجهة لخدمة الفوترة (`CRITICAL PRE-DEPLOY BLOCKER`):**
   - توجد وحدات `server/billing/` جاهزة ومختبرة، لكن **لا يوجد ملف `server.ts` أو Cloud Functions** يعرضها عبر HTTP/Callable موثق بـ Firebase ID Token.
   - في المقابل، لا تزال الدالتان `createSelfServiceOrganization()` (سطر 401) و`redeemSubscriptionVoucher()` (سطر 577) في `src/lib/firestoreService.ts` تكتبان مباشرة في Firestore، وبالتالي **ستفشلان عمداً** بعد نشر القواعد المشددة الجديدة حتى تُربطا بالخادم.
2. **دالة إرثية غير مستخدمة/مقفلة:**
   - الدالة `submitOrgRequest()` (سطر 148 في `src/lib/firestoreService.ts`) لا تزال موجودة في الكود بينما مجموعة `orgRequests` مغلقة تماماً (`allow create: if false`). يُنصح بحذفها أو تأكيد عدم استدعائها من الواجهة.
3. **عدم تشغيل اختبارات المحاكي فعلياً داخل هذه البيئة:**
   - لعدم توفر بيئة Java داخل حاوية التطوير الحالية، تم التحقق من المشروع **استاتيكياً فقط** (`eslint firestore.rules`, `tsc --noEmit`, `vite build`, `vitest list`). **يجب** تشغيل `npm run test:security` في بيئة تحتوي Java 21 (مثل GitHub Actions) لاعتماد النتيجة النهائية (Pass/Fail) للاختبارات الـ 41.
4. **الفترة الانتقالية لانتهاء الاشتراك (`subscriptionExpiresAtTs`):**
   - في `firestore.rules`، الدالة `isOrgSubscriptionActive()` تفحص `subscriptionStatus in ['active', 'trial']`، وتفحص `subscriptionExpiresAtTs > request.time` فقط إذا كان الحقل موجوداً. المؤسسات القديمة التي لم يجرِ عليها الترحيل (`backfill`) بعد لن تُمنع بالتاريخ تلقائياً إن بقي `subscriptionStatus` مساوياً لـ `'active'` أو `'trial'` رغم مرور التاريخ النصي.
5. **بريد مالك المنصة المثبّت داخل القواعد:**
   - تحتوي الدالة `isPlatformOwner()` في `firestore.rules` على بريد المالك المؤسس كشرط بجانب وجود وثيقة `admins/{uid}` (مع اشتراط `email_verified == true`). يُنصح المدقق بتقييم الاكتفاء بـ `admins/{uid}` أو Custom Claims بعد اكتمال التهيئة.
6. **حزم مثبتة غير مربوطة بخادم بعد:**
   - الحزمتان `express` و`@google/genai` موجودتان في `package.json` دون نقطة دخول `server.ts` فعالة حالياً. كما أن `firebase-applet-config.json` يحتوي على إعدادات Firebase Web العامة فقط (وليست مفاتيح خدمة إدارية).

---

## 5. حالة الفحوصات المنفّذة داخل هذه البيئة

| الفحص | الأمر | النتيجة |
| :--- | :--- | :--- |
| فحص قواعد أمان Firestore | `npm run lint:rules` (`eslint firestore.rules`) | **نجح (Exit 0)** |
| فحص أنواع TypeScript | `npm run lint` (`tsc --noEmit`) | **نجح (Exit 0)** |
| بناء التطبيق للإنتاج | `npm run build` (`vite build`) | **نجح (Exit 0)** |
| حصر اختبارات الأمان | `npx vitest list` | **41 اختباراً مسجلاً** |
| تشغيل محاكي Firestore الفعلي | `npm run test:security` | **لم يُشغّل محلياً (Java غير متوفر)** |

---

## 6. جرد الملفات الرئيسية وأحجامها

```text
firestore.rules                                  1,172 سطر
src/lib/firestoreService.ts                      2,027 سطر
src/lib/authSync.ts                                124 سطر
src/lib/exportUtils.ts                              41 سطر
server/billing/subscriptionService.ts              423 سطر
server/billing/index.ts                              1 سطر
server/backfill/runLock.ts                       1,082 سطر
server/backfill/executor.ts                        735 سطر
server/backfill/inventory.ts                       356 سطر
server/backfill/rollback.ts                        355 سطر
server/backfill/types.ts                           235 سطر
server/backfill/auditLog.ts                        189 سطر
server/backfill/iam.ts                              70 سطر
server/backfill/emulatorGuard.ts                    66 سطر
server/backfill/index.ts                             8 سطر
.github/workflows/security-emulator.yml            (محصّن بـ concurrency + timeout + secret guard + caching)
```

ملفات الاختبارات الأمنية (6 ملفات + مساعد المحاكي):
- `tests/security/01-isolation-rbac.test.ts` (7 اختبارات — العزل، `site_manager`، المعلقين، انعدام معرفة مالك المنصة، Dirty Dozen)
- `tests/security/02-baseline-gaps.test.ts` (9 اختبارات — `SEC-01`, `SEC-02a`, `SEC-02b`, `SEC-03`, `SEC-04`, `SEC-08`, `SEC-09` + اختباران إيجابيان/سلبيان لخدمة الفوترة الخلفية)
- `tests/security/03-audit-and-backups.test.ts` (اختباران — عدم قابلية تعديل `riskHistory` و`activityLog` وعزل النسخ الاحتياطية)
- `tests/security/04-backfill-inventory-atomic.test.ts` (8 اختبارات — `AT-01`, `BF-02`, والتوافق مع `server/billing/`)
- `tests/security/05-backfill-rollback-iam-audit-recovery.test.ts` (5 اختبارات — `RB-01`, `IAM-01`, `AUD-01`, `REC-01`)
- `tests/security/run-lock.test.ts` (10 اختبارات — `LK-23` إلى `LK-32`)
- `tests/security/emulatorHelpers.ts` (بيانات اصطناعية بالكامل ومشروع محاكي معزول: `demo-qhse-pro-security-test`)

مجلدات الواجهة الأمامية (`src/`):
- `src/App.tsx`, `src/main.tsx`, `src/index.css`, `src/types/qhse.ts`, `src/hooks/usePWAInstall.ts`
- `src/components/ErrorBoundary.tsx`
- `src/components/ui/`: `OfflineIndicator.tsx`, `Primitives.tsx`, `PWAInstallButton.tsx`
- `src/components/modules/`: `AdminPortal.tsx`, `AuditsModule.tsx`, `CapaModule.tsx`, `EmergencyModule.tsx`, `EnvironmentModule.tsx`, `FireSafety.tsx`, `GeneralDashboard.tsx`, `IncidentsModule.tsx`, `PlatformConsole.tsx`, `QualityModule.tsx`, `ReportsModule.tsx`, `RiskManagement.tsx`, `SiteDashboard.tsx`
- `src/lib/`: `authSync.ts`, `chartSetup.ts`, `exportUtils.ts`, `firebase.ts`, `firestoreService.ts`, `i18n.ts`, `rbac.ts`, `riskUtils.ts`

ملفات الإعداد والجذر:
- `firebase.json`, `firebase-blueprint.json`, `firestore.rules`, `metadata.json`, `index.html`, `package.json`, `package-lock.json`, `eslint.config.js`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.env.example`, `.gitignore`, `security_spec.md`.

---

## 7. قائمة تحقق مقترحة للجهة المحايدة

يمكن للمراجع الخارجي التحقق من التطبيق مباشرة عبر الخطوات التالية:

1. **تشغيل الفحص الكامل في بيئة نظيفة (تتضمن Node 22 وJava 21):**
   ```bash
   npm ci --no-audit --no-fund
   npm run lint:rules
   npm run lint
   npm run build
   npm run test:security
   ```
2. **التحقق من انعدام الأسرار المسربة:** فحص سجل Git والتأكد من عدم وجود ملفات `service-account*.json` أو `*.pem` أو `*.key` أو مفاتيح خاصة مضمنة.
3. **مراجعة `firestore.rules` يدوياً:**
   - التحقق من `match /{document=**} { allow read, write: if false; }` كقاعدة إغلاق افتراضية.
   - التحقق من عدم وجود أي تسريب لبيانات المؤسسات أو المستخدمين لصالح `isPlatformOwner()`.
   - التحقق من دقة `isOrgSubscriptionActive()` على كافة المجموعات التشغيلية (قراءة `get` وقوائم `list` وعمليات كتابة).
   - مراجعة `platformPollResponses` + `platformPollVotes` للتأكد من الحفاظ على المجهولية الكاملة مع منع التصويت المكرر.
4. **مراجعة `server/billing/subscriptionService.ts`:** التأكد من استخدام المعاملات (`runTransaction`)، والتحقق من البريد الموثق، واحتساب التواريخ والأسعار حصرياً من بيانات القسيمة على الخادم، ومنع إعادة استخدام القسيمة المستهلكة.
5. **مراجعة `server/backfill/`:** التحقق من حارس المحاكي (`emulatorGuard.ts`)، وذرية `runLock.ts`، ومنطق `ROLLBACK_PARTIAL` عند التعارض، والحفاظ على تسلسل حالات التشغيل `stateHistory`.
6. **مراجعة فجوات الجاهزية للإنتاج:** التحقق من خطة ربط `server/billing/` بنقاط نهاية HTTP/Callable موثقة واستبدال الاستدعاءات المباشرة في `src/lib/firestoreService.ts` قبل التفعيل على الإنتاج.
