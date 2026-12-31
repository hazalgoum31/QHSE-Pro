# دليل النشر والفحص والتراجع — QHSE Pro

> **تنبيه أمني:** لا تضع أي مفاتيح خدمة أو رموز سرية أو ملفات `.env` فعلية داخل المستودع أو داخل أوامر الدليل. تُدار الأسرار فقط عبر متغيرات البيئة الآمنة أو Secret Manager / Workload Identity.

---

## 1. التحقق الإلزامي قبل الإصدار

شغّل الأوامر التالية في بيئة تتضمن Node.js 22 وJava 21 (أو اعتمد على سير عمل `.github/workflows/security-emulator.yml`):

```bash
npm ci --no-audit --no-fund
node scripts/verify-deps.mjs
npm run lint:rules
npm run lint
npm run build
npx tsc -p tsconfig.server.json --noEmit
npm run build:server
npm run test:billing:http
GCLOUD_PROJECT=demo-qhse-pro-security-test FIREBASE_PROJECT_ID=demo-qhse-pro-security-test npm run test:security:emulator
```

يمكن تشغيل اختبارات الوحدة لاحقاً عند إضافتها عبر:

```bash
npm run test:unit
```

---

## 2. متغيرات البيئة المطلوبة لخدمة الفوترة (`server/billing`)

| المتغير | الغرض |
| :--- | :--- |
| `NODE_ENV` | اضبطه على `production` لتفعيل حارس بدء التشغيل (`STARTUP_GUARD_FAILED`) |
| `PORT` | منفذ الاستماع (الافتراضي `8080`) |
| `ALLOWED_ORIGINS` | قائمة النطاقات المسموح بها لـ CORS مفصولة بفواصل (دون `*`) |
| `FIREBASE_PROJECT_ID` | معرّف مشروع Firebase المستهدف (يُفضّل Workload Identity / ADC) |
| `FIRESTORE_DATABASE_ID` | معرّف قاعدة البيانات المسماة إن لم تكن `(default)` |
| `REDIS_URL` | مخزن Rate Limiter المشترك للإنتاج متعدد النسخ |
| `REPLICA_COUNT` / `CLOUD_RUN_MAX_INSTANCES` | عدد النسخ القصوى لتحديد إلزامية المخزن المشترك |
| `ALLOW_SINGLE_REPLICA_IN_MEMORY` | `false` دائماً في التوسع التلقائي؛ لا يُضبط على `true` إلا لنسخة واحدة مثبتة فقط |

---

## 3. بناء الصورة وفحص الدخان (Docker)

```bash
# 1) بناء الصورة
docker build -t qhse-pro-billing:<TAG> .

# 2) فحص دخان لنسخة واحدة مثبتة
docker run --rm -d \
  --name qhse-pro-billing-smoke \
  -p 127.0.0.1:8080:8080 \
  -e PORT=8080 \
  -e REPLICA_COUNT=1 \
  -e ALLOW_SINGLE_REPLICA_IN_MEMORY=true \
  -e ALLOWED_ORIGINS=https://<FRONTEND_ORIGIN> \
  -e FIREBASE_PROJECT_ID=<PROJECT_ID> \
  qhse-pro-billing:<TAG>

curl -fsS http://127.0.0.1:8080/healthz
docker inspect --format='{{.State.Health.Status}}' qhse-pro-billing-smoke

# 3) التحقق من فشل الإقلاع الآمن (Fail-Closed) عند تعدد النسخ بدون مخزن مشترك (يتوقع EXIT=1)
docker run --rm \
  -e REPLICA_COUNT=2 \
  -e ALLOWED_ORIGINS=https://<FRONTEND_ORIGIN> \
  qhse-pro-billing:<TAG> ; echo "EXIT=$?"

# 4) تنظيف حاوية الفحص
docker rm -f qhse-pro-billing-smoke
```

---

## 4. نشر قواعد `firestore.rules` وفحص ما بعد النشر

1. تأكد من أن `firebase.json` يستهدف قاعدة البيانات الصحيحة (خصوصاً مع قواعد البيانات المسماة).
2. شغّل `npm run lint:rules` ثم `npm run test:security:emulator` قبل أي نشر.
3. تأكد من أن الواجهة الأمامية تستدعي مسارات `server/billing` الموثقة بدلاً من الكتابة المباشرة لإنشاء التجربة واستبدال القسائم قبل تفعيل القواعد المشددة على الإنتاج.
4. بعد النشر، تحقق من جاهزية الخدمة:

```bash
curl -fsS https://<SERVICE_URL>/healthz
```

الاستجابة المتوقعة: رمز `200` ومحتوى `{"ok":true}`.

---

## 5. إجراءات التراجع الفوري عند الطوارئ (Rollback)

### أ) Cloud Run
```bash
# 1) استعراض آخر المراجعات لمعرفة المراجعة السابقة السليمة
gcloud run revisions list --service=<SERVICE_NAME> --region=<REGION> --project=<PROJECT_ID> --limit=5

# 2) تحويل 100% من الزيارات فوراً إلى المراجعة السابقة
gcloud run services update-traffic <SERVICE_NAME> \
  --region=<REGION> \
  --project=<PROJECT_ID> \
  --to-revisions=<PREVIOUS_REVISION_NAME>=100

# 3) التحقق من التوزيع والجاهزية
gcloud run services describe <SERVICE_NAME> --region=<REGION> --project=<PROJECT_ID> --format='value(status.traffic)'
curl -fsS https://<SERVICE_URL>/healthz
```

### ب) Docker
```bash
# تأكد من توفر الصورة السابقة محلياً قبل إيقاف الحالية
docker pull qhse-pro-billing:<PREVIOUS_TAG>

docker stop qhse-pro-billing && docker rm qhse-pro-billing
docker run -d --name qhse-pro-billing \
  --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  --env-file /etc/qhse-pro/billing.env \
  qhse-pro-billing:<PREVIOUS_TAG>

curl -fsS http://127.0.0.1:8080/healthz
```

تأكد أن صلاحيات ملف البيئة مقيدة (`chmod 600 /etc/qhse-pro/billing.env`).

### ج) قواعد Firestore
```bash
# استعادة ملف القواعد من آخر commit مستقر
git checkout <LAST_GOOD_COMMIT> -- firestore.rules

# فحص القواعد قبل إعادة النشر
npm run lint:rules

# إعادة نشر القواعد فقط
firebase deploy --only firestore:rules --project=<PROJECT_ID>
```

---

## 6. التنبيهات الأساسية وفحص الأسرار (Alerts & Secret Hygiene)

### 1. التنبيهات التشغيلية الإلزامية بعد النشر

- **التوفر وفحص الدخان (`/healthz`):** تنبيه فوري عند أي استجابة غير `200` أو ارتفاع أخطاء `5xx` لأكثر من دقيقتين متتاليتين.
- **حارس المصادقة على الفوترة (`/api/billing/*`):** تنبيه عند ظهور `200` على طلب غير مصادق عليه، أو قفزة غير معتادة في `401`/`403` قد تشير إلى كسر middleware أو إساءة استخدام.
- **حارس الإقلاع ومخزن Rate Limit:** مراقبة السجلات بحثًا عن `STARTUP_GUARD_FAILED`، أخطاء اتصال Redis (`ECONNREFUSED` / timeout)، أو ارتفاع زمن استجابة `RateLimitStore`.
- **الموارد وقواعد Firestore:** تنبيه عند تجاوز استهلاك الذاكرة `80%` (لتفادي OOM kills)، وارتفاع مفاجئ في `permission-denied` بعد نشر `firestore.rules`.

### 2. فحص نظافة الأسرار في CI/CD وقبل الدفع

- **منع تتبع ملفات الأسرار:** التحقق من خلو فهرس Git من `.env`، `.env.*` (باستثناء `.env.example`)، `*service-account*.json`، `*.pem`، و`*.key`.
- **فحص الأنماط الحساسة في الشيفرة والإعدادات:** تشغيل فحص آلي في خط أنابيب CI يرفض الدفع عند رصد مفاتيح أو رؤوس مفاتيح خاصة مضمّنة في `server/` أو `scripts/` أو `.github/`.
- **حقن المتغيرات وقت التشغيل فقط:** تمرير `ALLOWED_ORIGINS` وبيانات Redis المشترك عبر Secret Manager أو بيئة التشغيل، وليس داخل `Dockerfile` أو الصورة النهائية.
- **فحص الدخان السريع بعد النشر:** تشغيل `BILLING_SERVICE_URL=https://<SERVICE_URL> npm run test:smoke` (أو `node scripts/smoke-check.mjs https://<SERVICE_URL>`).

### 3. اختبار رفض CORS غير المصرح به في `scripts/smoke-check.mjs`

يُنفّذ `smoke-check.mjs` بعد فحص `/healthz` وحارس المصادقة على `/api/billing/trial` فحصين صريحين لعزل النطاقات (`ALLOWED_ORIGINS`) باستخدام قيمة افتراضية هي `https://evil.example.com` (أو ما يُمرَّر عبر `SMOKE_DISALLOWED_ORIGIN`):

- **فحص Preflight (`OPTIONS`):** يرسل `Origin` غير مصرح به مع `Access-Control-Request-Method: POST` ويتأكد من عدم رجوع `Access-Control-Allow-Origin` بقيمة `*` أو بنفس النطاق المرفوض.
- **فحص الطلب الفعلي (`POST`):** يرسل `Origin` غير مصرح به بدون توكن، ويتأكد من غياب انعكاس الترويسة ومن إرجاع `401` أو `403` (وليس `200`).

#### أوامر التشغيل والمراجعة

```bash
# تشغيل الفحص الكامل (صحة + مصادقة + رفض CORS)
BILLING_SERVICE_URL=https://<SERVICE_URL> npm run test:smoke

# تخصيص النطاق غير المصرح به للاختبار
SMOKE_DISALLOWED_ORIGIN=https://untrusted.test BILLING_SERVICE_URL=https://<SERVICE_URL> npm run test:smoke
```

