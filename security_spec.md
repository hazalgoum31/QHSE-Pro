# QHSE Pro Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Default Deny**: No collection or document is readable or writable unless explicitly authorized.
2. **Verified Identity**: All writes require `request.auth != null && request.auth.token.email_verified == true`.
3. **Site Isolation**: A `site_manager` can only read/write operational records (`risks`, `fireEquipment`, `fireInspections`, `actions`, `incidents`, `plans`, `drills`) whose `siteId` is listed in their active `users/{uid}.siteIds`.
4. **Admin Exclusive Operations**: Only admins (`exists(/admins/{uid})` or verified bootstrap email `hamouda14250@gmail.com`) can manage `sites`, `admins`, `users` role/site assignments, `userInvitations`, `audits`, `qualityPdca`, `swot`, `ishikawa`, `envMetrics`, `backups`, archive/restore `risks`, or transition CAPA to `verified`.
5. **Immutable Audit Trails**: `riskHistory` and `activityLog` are strictly append-only; `update` and `delete` are denied for all clients (even admins).
6. **Temporal Integrity**: `createdAt` and `updatedAt` must equal `request.time`.
7. **Immortal Ownership**: `ownerId` must equal `request.auth.uid` on creation and never change on update.
8. **Strict Key Allowlists & Size Bounds**: Every `create` uses `hasAll`/`hasOnly` and bounds every string and array size; every `update` runs the entity validation helper AND checks `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Fail with PERMISSION_DENIED)
1. **Self-Privilege Escalation**: Site manager updates `/users/{ownUid}` with `{ "role": "admin" }`.
2. **Unverified Admin Email Spoof**: Caller with `email: "hamouda14250@gmail.com"` and `email_verified: false` attempts to list `/sites`.
3. **Cross-Site Read**: Site manager assigned to `site-A` attempts to read `/risks/risk-1` with `siteId: "site-B"`.
4. **Shadow Ghost Field**: Authenticated user creates a risk with an extra undocumented field `{ "isApproved": true }`.
5. **ID Poisoning**: Creating `/risks/{id}` with a 200-character junk document ID containing invalid symbols.
6. **Immortal Field Tampering**: Updating a risk with a modified `ownerId` or `createdAt`.
7. **Client-Spoofed Timestamp**: Creating an incident with `createdAt: "2020-01-01T00:00:00Z"` instead of `serverTimestamp()`.
8. **History Tampering**: Any user (including admin) attempts to `update` or `delete` `/riskHistory/h1`.
9. **Unauthorized CAPA Verification**: Site manager attempts to update `/actions/a1` to `{ "status": "verified" }`.
10. **Unauthorized Risk Archival**: Site manager attempts to update `/risks/r1` to `{ "status": "archived" }`.
11. **PII Blanket Read**: Non-admin attempts to `list` `/users` collection to harvest user emails.
12. **Out-of-Bounds Risk Score**: Creating a risk with `initialSeverity: 9` or `initialScore: 99`.
