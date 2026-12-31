# Project memory

## Product intent & audience

- QHSE (quality/health/safety/environment) management app: organizations (مؤسسات) with sites (مواقع), risks (مخاطر), and incidents (حوادث); Arabic-speaking users.
- Backed by Firebase (Firestore + Auth); has production data (organizations, accounts, subscriptions) that must never be touched during development.

## Brand personality & voice

- Arabic UI; assistant communication in Arabic, reassuring and safety-conscious about protecting production data.

## Visual design & UX direction

- Firebase Emulator Suite UI available at http://127.0.0.1:4000 for inspecting data and creating test users.

## Decisions, constraints & rationale

- Local dev environment set up with Firebase emulators on a demo project (`demo-qhse-dev`, demo-* projects cannot reach real data): Firestore on port 8080, Auth on port 9099.
- App connects to emulators only when run in local dev mode; all other modes hit production unchanged.
- Seed-data script populates a fake organization, two sites, risks, and one incident; script hard-refuses to run against anything non-local.
- Emulator data persists across sessions via export/import files, excluded from the repo.
- Environment constraint: latest Firebase tools need Java 25 but the environment has Java 17; an older compatible Firebase tools version is pinned.
- Emulator Auth: platform owner is identified by a verified email created via the Auth tab in the emulator UI.
- Seed script uses Emulator REST API with `Authorization: Bearer owner` header; correct write path is `/v1/...` (`/emulator/v1/...` is for clearing data only).
- Security rules tests exist and were left untouched; unauthenticated writes are correctly rejected.
- Usage instructions live at the top of README.
- `.bolt/prompt` (if present) is authoritative for user's global instructions; not duplicated here.

## Open questions & assumptions

- Next change should be developed and tested against the emulator first before any production release.