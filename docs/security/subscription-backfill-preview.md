# Subscription Backfill Preview — Specification

**Status:** design and Emulator validation only  
**Branch:** `qhse-pro-development`  
**Production writes:** prohibited  
**Firebase deployment:** prohibited

## Purpose

Produce a deterministic, read-only preview for organizations missing `subscriptionAccessUntil`. The preview does not connect to Firestore, write documents, update subscription state, or perform a backfill. It receives already-read organization snapshots and returns proposed actions.

## Canonical date semantics

The current Cloud Functions implementation stores `subscriptionExpiresAt` as a `YYYY-MM-DD` date and computes the exclusive access deadline as midnight UTC on the following calendar day:

`subscriptionAccessUntil = (subscriptionExpiresAt + 1 calendar day) at 00:00:00.000Z`

This mirrors the existing `subscriptionAccessUntil()` helper. It does not add days to the expiry date based on the current date and does not move a past expiry forward.

## Preview decisions

| Decision | Condition | Proposed timestamp |
|---|---|---|
| `SET_FUTURE_DEADLINE` | Missing field; active/trial; valid expiry on or after as-of date | Following UTC midnight |
| `SET_HISTORICAL_DEADLINE` | Missing field; active/trial; valid expiry before as-of date | Following UTC midnight, still historical |
| `SKIP_ALREADY_PRESENT` | Field exists, including null or malformed values | None; never overwrite |
| `SKIP_NON_ACCESS_STATUS` | Status expired or suspended | None |
| `MANUAL_REVIEW_INVALID_STATUS` | Missing or unsupported status | None |
| `MANUAL_REVIEW_INVALID_EXPIRY` | Invalid/missing/non-calendar expiry | None |

The Preview never changes `subscriptionStatus`. Expired and suspended organizations are excluded even when their expiry date is in the future. Active/trial records with past expiry receive only a historical proposed deadline, which cannot extend access.

## Output

Each row includes organization ID, status, original expiry date, whether the access deadline exists, proposed UTC timestamp, decision, and reason. Summary counts are provided per decision. No email, phone, organization name, or other unnecessary tenant information is included.

## Safety invariants

1. Pure function only; no Firebase imports or I/O.
2. No write operation exists in the Preview module.
3. Existing values are never overwritten.
4. No invalid dates are normalized or guessed.
5. No status is promoted or changed.
6. Past expiry dates remain historical.
7. The as-of date is explicit and validated to make runs reproducible.
8. Emulator tests compare organization snapshots before and after Preview to prove no mutation.

## Emulator test matrix

- Active + future expiry.
- Trial + past expiry.
- Expired + future expiry.
- Suspended + future expiry.
- Invalid calendar date.
- Unsupported status.
- Existing access deadline.
- Invalid as-of date.
- Before/after document equality to prove read-only behavior.

## Rollback and audit design for a later, separately authorized migration

Preview itself needs no rollback because it performs no writes. A future migration must first persist an immutable run manifest with the original field state (including field absence), proposed value, source expiry date, status, calculation version, timestamp, and run ID. A rollback must compare the current value with the exact value written by that run and refuse to revert if any later subscription renewal or organization change has occurred.

## Known write paths from source review

- `functions/src/index.ts:createSelfServiceOrganization`: trusted transaction creates an organization with both expiry fields.
- `functions/src/index.ts:redeemSubscriptionVoucher`: trusted transaction updates status, expiry and access deadline together.
- `src/lib/firestoreService.ts:createSelfServiceOrganization`: callable wrapper only; no direct organization write.
- `src/lib/firestoreService.ts:redeemSubscriptionVoucher`: callable wrapper only; it invokes the trusted callable and performs no direct Firestore organization write.
- `src/lib/firestoreService.ts:rotateOrgSecretLink`: client batch updates organization slug/access metadata only; it does not write subscription fields.
- `src/lib/firestoreService.ts`: the inspected organization write sites contain no client-side writes to `subscriptionStatus`, `subscriptionExpiresAt`, or `subscriptionAccessUntil`.
- `firestore.rules`: organization create is denied to clients; client updates are restricted to name/slug/access metadata and timestamps, excluding all subscription fields.

Any additional writer discovered by repository-wide search must be classified before a future migration. No production inventory is possible from source code alone.


## Emulator-only inventory adapter (Stage 3)

The repository now includes `functions/scripts/subscription-inventory-preview.ts`, a command-line read adapter that reads only the `organizations` collection through Firebase Admin SDK and passes the minimal fields to the pure Preview function.

### Hard safety gate

The command refuses to start unless both conditions are true:

- `FIRESTORE_EMULATOR_HOST` points to `localhost` or `127.0.0.1`.
- `GCLOUD_PROJECT` (or `GOOGLE_CLOUD_PROJECT`) equals `demo-qhse-pro-security-test`.

This deliberately prevents this stage's tool from connecting to a live Firebase project. It is not a production inventory utility and must not be repurposed by removing the guard as part of this stage.

### Run against the Emulator

Start the Firestore Emulator with the isolated demo project, then run:

```bash
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GCLOUD_PROJECT=demo-qhse-pro-security-test npm run preview:subscriptions:emulator -- --as-of-date 2026-12-29 --page-size 200
```

To write a local JSON report, add a new, non-existing output path:

```bash
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GCLOUD_PROJECT=demo-qhse-pro-security-test npm run preview:subscriptions:emulator -- --as-of-date 2026-12-29 --page-size 200 --output ./subscription-inventory-preview.json
```

The output file is created exclusively (`wx`); an existing file is never overwritten. The report contains organization IDs and subscription metadata only, not organization names, emails, phone numbers, or operational records. Treat even this reduced report as sensitive.

### Read-only and pagination controls

- Reads are ordered by Firestore document ID and use cursor-based pages (default 200, maximum 500).
- The adapter exposes no write operation and contains no `set`, `update`, `delete`, batch-write, or transaction-write call.
- The CLI is protected by an Emulator-only project/host check.
- Tests cover multiple pages, stable ordering, an empty collection, invalid page size, and before/after equality of organization documents.
- The pure Preview calculation remains the only source of classification and deadline logic.

This stage does not query a production database, create a production report, execute a backfill, or change Firestore data. Those activities remain prohibited until separately reviewed and explicitly authorized.


## Stage 4 — Preview report and before/after review

The Preview row now reports both the presence state and the normalized current value of `subscriptionAccessUntil`:

- `currentAccessUntil`: `MISSING` or `PRESENT`.
- `currentAccessUntilValue`: existing ISO timestamp when the stored value is a Firestore Timestamp, Date, or ISO string; otherwise `null` while the presence state remains `PRESENT`.
- `proposedAccessUntil`: the calculated exclusive UTC deadline, or `null` when no change is proposed.

The report is a planning comparison, not a mutation plan that has been applied. For example, the Emulator fixture with an active subscription expiring on `2027-03-31` and no current deadline is reported as:

| Field | Before | Preview |
|---|---|---|
| Status | active | active (unchanged) |
| Expiry date | 2027-03-31 | 2027-03-31 (unchanged) |
| Current access deadline | Missing | Proposed: 2027-04-01T00:00:00.000Z |
| Decision | — | SET_FUTURE_DEADLINE |

The expired fixture is classified as `SKIP_NON_ACCESS_STATUS` with no proposed deadline, even when its expiry date is in the future. A trial fixture whose expiry is in the past receives a historical deadline only; the proposed timestamp is not moved forward to the as-of date.

### Stage 4 acceptance checks

The Emulator Preview test asserts:

1. Exact proposed UTC deadline for a future active expiry.
2. Historical deadline for a past trial expiry.
3. No proposed deadline for expired or suspended status.
4. Manual review for invalid status and invalid calendar expiry.
5. Exact existing deadline value is reported for a record where the field is already present.
6. Missing current deadline is distinguished from an existing deadline.
7. Summary counts reconcile with the number of scanned organizations.
8. A before/after snapshot comparison confirms that Preview does not mutate any organization document.

The report remains synthetic Emulator evidence only. It is not a report of production organizations and must not be described as a real-tenant inventory.


## Stage 5 — Manifest and rollback safety validation

**Status:** implementation and automated validation in progress  
**Scope:** plan-only model and rollback assessment; no migration executor  
**Allowed environment:** isolated Firebase Emulator test workflow only  
**Production Firestore writes / deployment:** prohibited

### Stage 5 implementation

The repository adds `src/lib/subscriptionBackfillManifest.ts` with pure functions:

- `buildSubscriptionBackfillManifest()` converts only `SET_FUTURE_DEADLINE` and `SET_HISTORICAL_DEADLINE` Preview rows into a plan-only manifest.
- Manifest metadata includes schema version, run ID, creation timestamp, as-of date, calculation version, and entries.
- Each entry explicitly records `beforeExists: false` and `beforeValue: null`. This represents a missing field and is not equivalent to an existing field whose value is `null`; such existing fields are excluded by Preview.
- Each entry records the organization ID, source status, source expiry, decision, and proposed value.
- The returned manifest, entries array, and entries are frozen in memory. This is an immutable in-process planning object, **not** a persisted or tamper-proof audit record.

### Rollback assessment contract

`assessSubscriptionBackfillRollback()` is a pure compare-before-restore assessment. It does not perform a Firestore write or delete.

| Result | Meaning | Required behavior for any future executor |
|---|---|---|
| `NOT_APPLIED` | No successful write by this run is recorded | Do not change the document |
| `RESTORE_ORIGINAL` | Current deadline exactly matches this run's recorded applied value | A separately authorized executor may restore the recorded original state |
| `ALREADY_RESTORED` | The original field-absent state is already present | Treat as idempotent; do not write |
| `CONFLICT` | Current value differs, or applied value does not match the manifest | Preserve current data; do not overwrite |

The comparison accepts a Firestore Timestamp, Date, or ISO timestamp representation. A later renewal or other value change produces `CONFLICT`. A future executor must perform the comparison and conditional restoration atomically in a Firestore transaction; this stage does not implement that executor.

### Stage 5 test coverage

`tests/security/subscription-backfill-manifest.test.ts` covers:

1. Plan-only manifest generation for eligible records only.
2. Explicit distinction between an absent field and an existing `null` field.
3. Frozen manifest and entries.
4. Invalid run metadata and duplicate candidate rejection.
5. Rollback eligibility only when the current value equals the run's applied value.
6. Conflict on a changed/renewed value, with no restore instruction.
7. Idempotent handling when the original absent state is already restored.
8. No rollback when the write was never applied.
9. Fail-closed behavior when the recorded applied value differs from the manifest.

These tests are executed by the existing `Security & Rules Emulator Gate` workflow on `qhse-pro-development`. The Stage 5 module itself performs no Firebase I/O; its tests do not write to the `organizations` collection.

### Explicit exclusions and exit criteria

- No production or live Firebase inventory.
- No manifest persistence, migration runner, backfill, rollback writer, or Firestore schema/rules change.
- No writes to production or deployment.
- Stage 5 can be considered validated only after TypeScript checks and the full Emulator CI suite pass, and the resulting test report is reviewed.
- Any future persistence or migration executor requires a separate design review, Emulator transaction/concurrency tests, and explicit authorization before production access.


## Stage 6 — Atomic transaction and concurrency validation

**Status:** Emulator-only test model; no application or Cloud Functions executor  
**Branch:** `qhse-pro-development`  
**Allowed environment:** `demo-qhse-pro-security-test` with local Firestore Emulator  
**Production reads/writes, migration execution, and deployment:** prohibited

### Objective

Validate the Firestore transaction contract required by any separately authorized future migration. Stage 6 adds a test-only transaction harness under `tests/security/`; it is not imported by application code or Cloud Functions and is not a reusable production command.

### Transaction contract modeled by the test harness

For each bounded manifest batch, the test harness performs the following inside one Firestore transaction:

1. Read the run marker and every target organization document before queuing any writes.
2. If the run marker already exists, compare its calculation version and complete candidate set. Return `ALREADY_APPLIED` only when every current organization value still equals the recorded proposed value; otherwise return `CONFLICT`.
3. For a new run, require every organization document to exist, retain the exact source subscription status and expiry from the Preview, and still have no `subscriptionAccessUntil` field. Field absence is checked separately from a stored `null`.
4. If any precondition fails, return `CONFLICT` without writing any organization or run marker.
5. If all preconditions pass, queue the proposed deadline updates and a run marker in the reserved Emulator-only collection `__stage6EmulatorRuns`, in the same transaction.
6. The test-only fault-injection case throws after writes are queued but before commit, proving that neither the organization updates nor the run marker becomes visible.

The harness returns only `APPLIED`, `ALREADY_APPLIED`, or `CONFLICT`. It does not implement retry orchestration outside Firestore's transaction retry mechanism, persistence in production, rollback, or a migration runner.

### Concurrency and atomicity test matrix

`tests/security/subscription-backfill-transaction-emulator.test.ts` covers:

- Organization deadline and run marker commit together.
- Repeating the same run is idempotent.
- Two concurrent requests with the same run ID produce one application and one idempotent result.
- Two competing run IDs targeting the same organization produce one application and one conflict.
- A source status or expiry changed after Preview is rejected.
- A multi-organization batch with one stale candidate writes none of its candidates.
- An aborted transaction leaves neither organization changes nor a run marker.
- An existing target field, including explicit `null`, is never overwritten.
- Reusing a run ID with a different candidate manifest is a conflict.
- A concurrent subscription renewal remains authoritative regardless of transaction commit order.

### Important scope limitations

- The test harness uses the Firebase client SDK against the local Firestore Emulator with rules disabled for synthetic fixtures. It validates Firestore transaction semantics, not production Admin SDK authorization, IAM, service-account isolation, or deployed Cloud Functions behavior.
- `__stage6EmulatorRuns` is a test-only collection name and must not be treated as an approved production schema.
- A Firestore transaction is atomic only for the documents in that transaction. A future large migration must use bounded batches, with independently recorded batch states and resumable/idempotent orchestration; it cannot claim one global atomic transaction across an unbounded tenant inventory.
- The transaction must re-read and revalidate current status, expiry, and field absence on every retry. A later renewal or other change must result in a conflict or be preserved by the competing trusted transaction.
- The production writer, durable immutable manifest, rollback transaction, IAM design, and operational runbook remain out of scope and require a separate review and explicit authorization.

### Stage 6 exit criteria

Stage 6 is validated only when TypeScript checks, Firestore Rules lint, and the complete isolated Emulator CI suite pass, and the test report is reviewed. A successful CI run is evidence for this test model only; it does not authorize or perform any production backfill or deployment.


## Stage 8.1 — Manifest source-of-truth validation (BF-01)

**Scope:** strengthen the pure plan-only manifest builder and its unit tests. No inventory, Firebase I/O, migration executor, rollback writer, production access, or deployment is introduced.

Before a Preview candidate is accepted into a manifest, the builder independently recomputes the exclusive deadline from the validated source expiry date:

`subscriptionExpiresAt + 1 calendar day at 00:00:00.000Z`

The builder rejects the candidate if `proposedAccessUntil` differs from this independently calculated value. It also derives the expected decision from `sourceExpiry` and the Preview's validated `asOfDate`:

- Expiry before `asOfDate` must be `SET_HISTORICAL_DEADLINE`.
- Expiry on or after `asOfDate` must be `SET_FUTURE_DEADLINE`.

This prevents a forged or modified Preview row from injecting an arbitrary later deadline or relabeling a historical expiry as a future-access candidate. Existing-field and status checks remain unchanged.

### Stage 8.1 test additions

- Reject an arbitrary future proposed timestamp that does not equal the deadline derived from source expiry.
- Reject a forged future/historical decision inconsistent with source expiry and `asOfDate`.
- Retain positive coverage for active future expiry and trial historical expiry, including exact UTC deadline values.

### Exit criteria

Stage 8.1 is accepted only after reviewing the diff and a successful full development-branch Emulator CI run, including TypeScript checks and all security tests. This acceptance applies only to the validation logic and synthetic Emulator test scope; it does not authorize Stage 8.2, production access, backfill, rollback, or deployment.
