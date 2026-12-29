# Subscription Backfill — Stage 7 Execution and Rollback Review

**Review status:** Emulator-only security refactor and execution/rollback design review  
**Working branch:** `qhse-pro-development`  
**Production Firestore access:** prohibited in this stage  
**Backfill / rollback execution:** not implemented and not authorized  
**Firebase deployment:** prohibited

## 1. Executive decision

Stage 7 reviews the final operating model for a future `subscriptionAccessUntil` backfill and addresses the Firestore Rules expression-exhaustion finding observed in CI 60.

The intended outcome is a reviewed plan with tested safeguards, not a live migration. The changes in scope are a narrowly targeted Firestore Rules refactor, an Emulator-bound read-only inventory client, regression coverage, and a CI guard against expression exhaustion. No production executor, migration command, rollback writer, scheduled job, or deployed function is introduced.

## 2. CI 60 finding and root cause

CI 60 completed successfully with 51 tests across 9 test files. However, the Emulator job log contained the explicit message:

`Unable to evaluate the expression as the maximum of 1000 expressions to evaluate has been reached`

The message occurred while evaluating the `update` rule for `/risks/{riskId}` (then line 815). The denial was therefore not sufficient evidence that the policy itself had been fully evaluated.

The risk-update rule combined:
- the full `isValidRisk()` schema validation;
- an `isOrgAdmin()` branch;
- a site-manager branch through `hasOrgSiteAccess()`;
- nested checks in which `hasOrgSiteAccess()` re-entered `isOrgAdmin()` and `isOrgMember()`;
- repeated profile and subscription checks.

That structure duplicated expression work on a single update request. The rules engine documents a maximum of 1,000 expressions per request and a maximum of 10 `let` bindings in a function. The request-level document-access-call limits are separate and must also remain in view.

Official references:
- [Firestore Security Rules structure and limits](https://firebase.google.com/docs/firestore/security/rules-structure)
- [Firestore Security Rules conditions and access-call limits](https://firebase.google.com/docs/firestore/security/rules-conditions)


## 3.1 Read-only inventory adapter boundary

The Stage 3 reader originally accepted an arbitrary Admin SDK `Firestore` object as an argument. Although its CLI entry point checked the Emulator environment, a caller importing the exported reader could supply a different database object and bypass that CLI guard. This was a read-boundary weakness even though the reader itself contains no write calls.

Stage 7 narrows that boundary:

- the reader accepts only a module-branded `EmulatorInventoryClient` returned by `initializeEmulatorInventoryDb()`;
- the reader revalidates the current local Emulator host and exact demo project on every call;
- the factory refuses to reuse an already initialized Firebase app name, avoiding accidental reuse of an app configured elsewhere;
- the CLI now uses this same factory and closes the app in a `finally` block;
- tests reject a raw Firestore object, reject a changed/non-local host, and reject Firebase app-name reuse.

This is a defensive application-level guard, not a substitute for network egress restrictions, separate emulator credentials, or production IAM isolation. No reader should be pointed at production as part of this project stage.

## 3. Stage 7 Rules change

### Implemented refactor

A dedicated `canUpdateRisk(existingRisk, incomingRisk)` rule function now evaluates the risk-update role and scope using one profile/organization context:

- verified authentication;
- existing user profile present and active;
- profile belongs to the existing risk's organization;
- organization subscription status is `active` or `trial`;
- `subscriptionAccessUntil` is a timestamp and has not elapsed;
- an organization admin may update according to the existing admin branch;
- a site manager must be assigned to the risk's site, the risk must remain active, and the changed-key set must remain within the prior allowlist.

The helper uses 9 `let` bindings, below the Rules language limit of 10. The existing immutable risk fields (`orgId`, `ownerId`, `createdAt`, `siteId`) and server timestamp check remain in the outer update rule. The allowed site-manager key list remains unchanged.

### Regression coverage

The RBAC suite now runs two separate test cases, each with a fresh Emulator fixture:
1. `allows an assigned site manager to update an allowed risk review field` — asserts success, then reads the document back and verifies the new `reviewNote` value;
2. `denies a site manager from archiving an active risk` — asserts denial, then reads the document back and verifies the risk remains `active`.

These tests are independent: the denial case does not depend on a preceding successful mutation, and the allowed case proves that the same authorization path can succeed. Existing cross-site denial and tenant-isolation checks remain separate.

### CI guard

The Emulator workflow now retains the emulator output during the test step and fails the job if it contains the exact 1,000-expression exhaustion message. This prevents an expected-denial assertion from hiding the same evaluator-limit defect in a future run.

No other collection's authorization policy is changed by this targeted refactor. Other rule paths still require ongoing complexity monitoring.

## 4. Final future execution design — not implemented

A future backfill must pass all gates below before any production authorization is considered.

### 4.1 Eligibility is fixed and fail-closed

| Source state | Future treatment |
|---|---|
| `active` or `trial`, valid expiry, field absent | Candidate for proposed deadline |
| `active` or `trial`, expiry in the past | Historical deadline only; never move it forward |
| `expired` or `suspended` | Exclude; do not grant access |
| Existing `subscriptionAccessUntil`, including stored `null` | Skip; never overwrite |
| Missing/unsupported status or invalid expiry | Manual review; do not infer a value |

The date calculation remains the approved exclusive UTC boundary: midnight UTC on the calendar day after `subscriptionExpiresAt`. The Preview's `asOfDate` must be explicit and fixed for the run.

### 4.2 Freeze and validate the manifest

Before any future execution:
- Freeze the Preview JSON and plan-only manifest as immutable review artifacts outside the live organization documents.
- Sort entries deterministically by organization ID.
- Record `runId`, `calculationVersion`, schema version, `asOfDate`, creation time, total scanned, candidate counts, exclusions, and manual-review counts.
- Calculate and independently verify a SHA-256 digest of the exact manifest bytes.
- Preserve the original field-presence state separately from its value. An absent field is not equivalent to a field stored as `null`.
- For each candidate preserve the source `subscriptionStatus`, `subscriptionExpiresAt`, proposed deadline, and a canonical fingerprint of the subscription-relevant source fields.
- Require a separate human approval against the exact manifest digest. Any regenerated Preview or digest change invalidates that approval.

The current Stage 5 manifest is an in-memory `PLAN_ONLY` object. It is not a persisted, tamper-evident run record and does not yet contain a manifest digest or durable per-entry application outcome. Those are future prerequisites, not current capabilities.

### 4.3 Bounded batch strategy

A future large run must not be treated as one global transaction. Firestore atomicity applies to the documents included in an individual transaction or batch; separate batches can succeed or fail independently.

Recommended initial operating policy:
- deterministic ordering and fixed batch boundaries;
- begin with a conservative cap of 50 organizations per batch, then validate transaction size and latency in Emulator/load testing before changing it;
- each batch has a stable `batchId` derived from `runId` and its manifest range;
- no batch may include an organization absent from the approved manifest;
- a failed or conflicted batch stops subsequent batches until reviewed.

The number 50 is a conservative project policy for initial validation, not a Firestore platform maximum.

### 4.4 Transaction contract

For each future batch, a trusted server-side executor must:

1. Read the batch/run marker and every target organization document before queuing writes.
2. Verify manifest digest, batch identity, and idempotency state.
3. Require every target document to exist.
4. Revalidate the exact source status, expiry, field absence, and subscription-source fingerprint against the approved manifest.
5. Treat any renewal, suspension, expiry change, or pre-existing deadline as a conflict. Do not repair or overwrite it automatically.
6. Queue the deadline updates and immutable batch outcome record in the same transaction.
7. Commit the batch only if every candidate precondition passes. Otherwise commit no organization changes for that batch.
8. Keep the transaction callback free of external side effects because Firestore may retry it after concurrent edits.
9. Treat a retry with the same batch identity and same manifest digest as idempotent only after verifying the resulting organization state. A reused ID with a different digest is a hard conflict.

A production executor would require a separately reviewed backend identity with least-privilege IAM, explicit environment allowlisting, and operational safeguards. Client-side writes are not an acceptable execution path.

Official transaction behavior and limits:
- [Firestore transactions and batched writes](https://firebase.google.com/docs/firestore/manage-data/transactions)
- [Firestore quotas and request limits](https://firebase.google.com/docs/firestore/quotas)

### 4.5 Durable audit and progress model

A future run ledger must be append-only from the application's perspective and must contain no unnecessary organization PII.

At minimum:
- run header: run ID, manifest digest, calculation version, operator/approver identity, approved time, as-of date, state and aggregate counts;
- batch record: batch ID, ordered organization IDs or an integrity-protected range reference, attempt count, commit outcome, timestamps, conflict reason and digest;
- per-entry outcome: source snapshot, before field presence/value, proposed value, exact applied value, applied timestamp and owning batch ID;
- final reconciliation: scanned = applied + skipped + manual review + conflicts, with each category disjoint and countable.

The ledger must not be writable by tenant clients and must not be editable/deletable by the process being audited. Its storage location and access model require separate security review; no schema is created in this stage.

### 4.6 Stop conditions and operational controls

Stop the run immediately on:
- any manifest digest mismatch;
- any source status/expiry/fingerprint mismatch;
- an existing access deadline;
- transaction retries exhausted;
- expression-evaluation or Rules access-call limit errors;
- unexpected write count, missing audit marker, or reconciliation mismatch;
- any unexpected emulator/project/environment identity.

No automatic conflict resolution, deadline extension, status promotion, or destructive cleanup is permitted.

## 5. Final rollback design — not implemented

Rollback is a separate, explicitly approved run. It is not an inverse blind write.

For each entry marked as successfully applied by the original run:

1. Read the organization and original batch/entry ledger inside a transaction.
2. Verify the original run ID and manifest digest.
3. Require the current `subscriptionAccessUntil` to equal the exact value recorded as written by the original run.
4. Revalidate the current subscription status and expiry against the application-time snapshot. If a renewal, suspension, expiry change, or other subscription-relevant change occurred, return `CONFLICT`.
5. If the field is already absent and the ledger proves the original field was absent, return `ALREADY_RESTORED` without writing.
6. If the original run did not apply the entry, return `NOT_APPLIED`.
7. Only on an exact match may a separately authorized rollback transaction remove `subscriptionAccessUntil` and append the rollback outcome atomically.
8. Never delete the organization document; never change `subscriptionStatus`, `subscriptionExpiresAt`, owner, billing details, or unrelated fields.
9. Never force-restore a conflict. Quarantine it for manual review.

The current Stage 5 `assessSubscriptionBackfillRollback()` only assesses a supplied current state and supplied applied value. It is not a writer, does not atomically read Firestore, and is not sufficient on its own as a durable production rollback record.

## 6. Emulator acceptance matrix

Before Stage 7 can be marked validated:
- Rules lint and TypeScript typecheck pass.
- The full isolated Emulator suite passes.
- An assigned site manager can update an allowed risk review field.
- The same site manager cannot archive a risk.
- Cross-site and cross-tenant reads/writes remain denied.
- Expired/suspended organizations cannot use operational paths.
- The workflow log contains no 1,000-expression exhaustion message.
- The inventory reader rejects raw/unbranded Admin Firestore objects and revalidates the Emulator host/project before every read.
- The transaction Stage 6 cases remain green.
- No production Firebase project, credential, or endpoint is used.

## 7. Explicit non-goals and approval boundary

This stage does **not**:
- implement or deploy a production migration executor;
- persist a live run manifest or migration ledger;
- write/delete organization data;
- execute backfill or rollback;
- change subscription status, expiry dates, or billing data;
- alter production Firestore Rules;
- deploy Firebase;
- modify `main`.

Any future production operation requires a separate written approval covering the exact manifest digest, target count, execution identity, batch size, rollback authority, maintenance window, and stop/incident contact. Passing Emulator CI is not authorization for production execution.
