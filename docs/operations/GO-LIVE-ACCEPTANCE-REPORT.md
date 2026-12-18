# GASTERUS V3 Go-Live Acceptance Report

Status format: `PASS`, `FAIL`, `BLOCKED`, `BELUM TERBUKTI`, or `SUDAH DIPERIKSA`.

## 1. Repository and release

- Repository: `rajawali50121-cpu/gasterus-v3`
- PR: `#211`
- Branch: `chore/prepare-gasterus-deployment-2026-12`
- Base: `master`
- Tested/observed head: `b7c5d8f7da7740b0c3e3880918ef053ae7611bbf`
- PR state: open Draft
- Working tree: clean
- Final decision: `NOT GO-LIVE READY`
- No production deployment, DNS change, database change, ledger change, balance change, secret rotation, merge, or betting activation was performed.

## 2. Evidence summary

### CI and source verification

| Item | Status | Evidence |
|---|---|---|
| Backend/repository checks at observed head | PASS | `50263362153` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362153 |
| Sportsbook tests at observed head | PASS | `50263362058` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362058 |
| Soccer v4 isolated worker at observed head | PASS | `50263362089` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362089 |
| Cloudflare Pages deployment at observed head | PASS | Preview deployment `484bde2b-8490-4f4e-bd66-fa329b27d9c5`; commit `b7c5d8f` |
| Local OWNER/PAGES proxy regression suite | PASS | 19 tests passed, 0 failed |
| Required branch status checks | SUDAH DIPERIKSA | `gh pr checks --required` reported no required checks configured |

The CI and package counts are not runtime acceptance evidence. Staging and production gates remain independently unproven.

## 3. Blocker register

### GL-001 OWNER proxy 404

- Status: `BELUM TERBUKTI`
- Symptom: historical `/api/owner/me` and `/api/owner/sportsbook/v2/readiness` returned HTTP 404.
- Verified source behavior:
  - `frontend/_worker.js` identifies `/api/owner` paths and injects `ADMIN_PROXY_SECRET` server-side.
  - Browser-supplied `x-internal-proxy-secret` is deleted and replaced.
  - `backend/src/app.js:44` returns 404 for missing or mismatched internal proxy secret.
  - `backend/src/app.js:491` registers `GET /api/owner/me`.
  - `backend/src/app.js:157` registers `GET /api/owner/sportsbook/v2/readiness`.
- Root cause: not proven. Source is consistent, but live upstream and request-correlation evidence is unavailable.
- Impact: valid OWNER authentication cannot be accepted for staging E2E.
- Required correction: prove or disprove proxy secret mismatch, wrong backend origin, stale deployment, or route rewriting using correlation IDs and controlled Railway/Cloudflare logs.
- Owner: system owner for Cloudflare/Railway runtime evidence; Copilot may perform source, local test, and staging deployment work.
- Test: exact-owner-route forwarding, missing-secret fail closed, browser spoof prevention, and MEMBER regression tests.
- Change: no secret, routing, or production configuration was changed.

### GL-002 DNS and Preview reachability

- Status: `BLOCKED`
- Evidence: both the immutable and branch preview hostnames failed local DNS resolution:
  - `381aebce.gasterus-v3.pages.dev`
  - `chore-prepare-gasterus-deplo.gasterus-v3.pages.dev`
- Impact: Pages runtime response, Pages function handling, backend origin, and Railway log correlation cannot be tested from this environment.
- Required evidence: an owner-accessible DNS/Pages status check, active Preview deployment URL, or an authorized runtime connector.
- No DNS or production domain change was made.

### GL-003 Staging database isolation

- Status: `BLOCKED`
- Required evidence: Railway staging project/environment/service identity; runtime PostgreSQL metadata; API and worker database identity; staging Redis identity; migration history; and proof that no staging service uses production.
- Current limitation: Railway/Supabase/PostgreSQL/Redis CLIs and credentials are unavailable in this execution environment.
- Impact: synthetic member and virtual ticket creation remains prohibited.
- Owner action: provide read-only runtime evidence or owner-executed SQL/CLI output with no secret values.

### GL-004 Staging Redis isolation

- Status: `BLOCKED`
- Required evidence: safe staging Redis identity and same-Redis evidence for API/worker.
- Impact: queue, lease, and global 1-QPS isolation not runtime-proven.
- Owner action: same runtime access as GL-003.

### GL-005 Soccer v4 and Regular V1 actual entitlement

- Status: `BELUM TERBUKTI`
- Existing CI and source checks cover isolated behavior, but actual provider entitlement and live feed responses remain owner/runtime evidence.
- Impact: real market availability and quota consumption cannot be certified.
- Required evidence: provider dashboard entitlement, actual fixture/timeline/result responses, FT/HT mapping, and shared 1-QPS observations.
- No provider quota was consumed in this audit.

### GL-006 Odds engine, liability, and Auto-Betstop

- Status: `SUDAH DIPERIKSA`
- CI evidence includes sportsbook tests and isolated market/odds/settlement suites.
- Historical head: 145 tests, 143 passed, 2 skipped, 0 failed.
- Runtime trigger and live staging evidence remain required before betting activation.

### GL-007 Betting, settlement, reversal, and reconciliation

- Status: `SUDAH DIPERIKSA`
- Isolated CI coverage includes atomic rollback, settlement reversal, idempotency, and reconciliation assertions.
- Staging HTTP ticket lifecycle remains `BLOCKED` by GL-001 through GL-003.
- No staging or production ticket, balance, or ledger entry was created.

### GL-008 Worker shutdown and recovery

- Status: `PASS`
- Evidence:
  - Existing isolated worker shutdown/recovery integration passed in CI run `50263362153`.
  - Historical staging redeploy evidence reported graceful child shutdown and no forced kill.
  - The historical staging result is not relabeled as a new runtime verification at the current head.

### GL-009 Backup and isolated restore

- Status: `BLOCKED`
- Required evidence: backup timestamp/target, isolated restore target, schema and migration availability, critical table availability, ledger balance reconciliation, and application compatibility.
- Owner action: Supabase Dashboard backup/restore verification. No in-place restore was performed.

### GL-010 Production environment

- Status: `BLOCKED`
- Historical evidence: Offline/staged-delete, no active deployment, critical issue, and legacy worker DNS failure.
- No current owner-access runtime evidence was available.
- Required evidence: project/environment identity, service/deployment state, DB/Redis identity, migration compatibility, health, secrets-presence-only check, betting flag OFF, settlement flag OFF, monitoring, and rollback plan.
- No production activation or destructive service change was performed.

## 4. Code and test changes

### Exact regression coverage added

- File: `backend/tests/canonical-host.test.js`
- Change: added exact forwarding assertions for `/api/owner/me` and `/api/owner/sportsbook/v2/readiness`, preserving browser spoof rejection and OWNER secret replacement.
- Change: added source assertions that the two OWNER routes are registered and no OWNER catch-all is introduced.
- Root cause/reason: the previous tests covered `/api/owner/login` but not the two observed failing endpoints.
- Regression risk: low; test-only change.
- Validation: local proxy suite passed 19 tests.

No production code defect was changed because no live evidence proved that source routing or secret handling is defective.

## 5. Current external owner actions

1. Supply owner-accessible evidence that the active Pages Preview deployment exists and its DNS resolves.
2. Confirm without revealing values that Preview `BACKEND_URL` targets the staging API and `ADMIN_PROXY_SECRET` is bound only server-side.
3. Issue one harmless no-session `/api/owner/me` request with a unique correlation ID.
4. Verify the same correlation ID at Pages and Railway; determine whether the request reaches the backend, whether internal auth accepts it, and whether the backend then returns 401 `AUTH_REQUIRED`.
5. Do not rotate secrets unless runtime evidence proves mismatch.
6. Provide safe Railway/Supabase runtime evidence for staging project/environment/service and database/Redis identities.
7. Verify staging migration history and ledger read-only reconciliation.
8. Provide backup existence and perform an isolated restore in a non-active target.
9. Audit/authorize production recovery only after staging evidence is complete.

## 6. Rollback and residual risk

- Code rollback: remove/omit test-only commit or revert only the test file if PR scope is later reduced.
- Deployment rollback: no source deployment was initiated in this audit.
- Staging rollback: no staging state changed.
- Production rollback: no production change was made; owner retains the staged-delete state and must not authorize forced recovery based on this report.
- Residual risk: OWNER runtime auth, database/Redis isolation, live provider entitlement, staging HTTP E2E, restore, and current production health are all unresolved.

## 7. Final decision

`NOT GO-LIVE READY`
