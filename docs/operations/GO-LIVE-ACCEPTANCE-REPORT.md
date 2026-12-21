# GASTERUS V3 Go-Live Acceptance Report

> **HISTORICAL SNAPSHOT — NOT THE CURRENT RELEASE STATUS.** This report records the earlier PR #211 audit at head `19b914d6d41a8d4a9437cf19c84e49b824162b0f`. PR #211 was subsequently merged on 2026-12-20. Keep the evidence below for audit history, but do not use its PR state, commit, CI, working-tree, or deployment statements as current facts. Current stabilization evidence is tracked in PR #213 and the follow-up readiness fix PR #214. Production remains NO-GO until the latest release gates are independently proven.


Status format: `PASS`, `FAIL`, `BLOCKED`, `BELUM TERBUKTI`, or `SUDAH DIPERIKSA`.

## 1. Repository and release

- Repository: `rajawali50121-cpu/gasterus-v3`
- PR: `#211`
- Branch: `chore/prepare-gasterus-deployment-2026-12`
- Base: `master`
- Latest branch head observed before this report-only follow-up: `19b914d6d41a8d4a9437cf19c84e49b824162b0f`
- Last source/test change: `0447a8fa3e86db54118ebc0c7067e6c5b60dcc3f`; `19b914d` changed documentation only.
- PR state: open Draft
- Working tree: clean
- Final decision: `NOT GO-LIVE READY`
- No production deployment, DNS change, database change, ledger change, balance change, secret rotation, merge, or betting activation was performed.

## 2. Evidence summary

### CI and source verification

| Item | Status | Evidence |
|---|---|---|
| Backend/repository checks at previous head | PASS | `50263362153` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362153 |
| Sportsbook tests at previous head | PASS | `50263362058` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362058 |
| Soccer v4 isolated worker at previous head | PASS | `50263362089` - https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50263362089 |
| Backend/repository checks at code/test head `0447a8f` | BLOCKED | `50308545602`: `action_required`; zero jobs and zero check runs |
| Sportsbook tests at code/test head `0447a8f` | BLOCKED | `50308545605`: `action_required`; zero jobs and zero check runs |
| Soccer v4 isolated worker at code/test head `0447a8f` | BLOCKED | `50308545569`: `action_required`; zero jobs and zero check runs |
| Backend/repository checks at report head `19b914d` | BLOCKED | `50309465188`: `action_required`; zero jobs and zero check runs |
| Sportsbook tests at report head `19b914d` | BLOCKED | `50309465268`: `action_required`; zero jobs and zero check runs |
| Soccer v4 isolated worker at report head `19b914d` | BLOCKED | `50309465238`: `action_required`; zero jobs and zero check runs |
| Cloudflare Pages deployment at code/test head `0447a8f` | PASS | Preview deployment `4ad0d577-eade-4e5d-a11e-ccf8023bc025` |
| Railway staging API at code/test head `0447a8f` | PASS | Status context deployment reference `4617d838-8f96-4fd8-a736-cde21b8c7136` |
| Railway staging Soccer worker at code/test head `0447a8f` | PASS | Status context deployment reference `f167623b-88a3-4f2e-8fb9-05236a30b194` |
| Cloudflare Pages deployment at report head `19b914d` | PASS | Deployment `5f872bba-3065-4db7-9c1b-a4a8cfb256c7` |
| Railway staging API at report head `19b914d` | PASS | Status context deployment reference `c651c558-87cc-4c26-b256-8f21b9f8b597` |
| Railway staging Soccer worker at report head `19b914d` | PASS | Status context deployment reference `02ea9adc-76ba-419c-959a-0f6210fe5956` |
| Local OWNER/PAGES proxy regression suite | PASS | 19 tests passed, 0 failed |
| Required branch status checks | SUDAH DIPERIKSA | `gh pr checks --required` reported no required checks configured |

CI on `b7c5d8f` passed historically. CI was not executed on either the code/test head `0447a8f` or the report-only head `19b914d`: the runs ended `action_required`. The latest observed branch head `19b914d` is report-only relative to `0447a8f`; its three exact run IDs are listed above. Successful staging deployment status contexts are not proof that the domains or application runtime are reachable. Staging and production gates remain independently unproven.

## 2.1 Final-SHA Actions diagnosis

- Runs on both `0447a8f` and report-only `19b914d` are `pull_request` events on the same-repository PR #211, with the expected respective head SHAs.
- Run metadata reports `status=completed`, `conclusion=action_required`; each Actions job list is empty.
- Each associated GitHub Actions check suite reports `latest_check_runs_count=0`; no job/check run was created.
- The three workflow files use `pull_request` triggers and contain no `environment:` declaration or workflow-level manual approval condition.
- Repository environments visible to this session report no protection rules; each run's pending deployments endpoint returned an empty list. This rules out a pending environment deployment approval as the observed gate.
- The workflow approval endpoint returned an empty list. The repository Actions permissions and workflow-permissions APIs returned HTTP 403 `Resource not accessible by integration`, so the session cannot inspect repository/org Actions policy or explain the exact policy label.
- Diagnosis: `SUDAH DIPERIKSA` that the stop occurred before runner/job scheduling, not in test execution or a deployment environment gate. The precise repository/org approval policy remains `BELUM TERBUKTI` because settings access is denied.
- Owner action: open each run link below while signed in as a repository/org administrator. If GitHub presents **Approve and run**, review the workflow diff and approve the expected PR run. If it does not, inspect repository and organization **Settings → Actions → General** for workflow approval/action restrictions, and ask an administrator to identify the policy that returned `action_required`. Do not loosen/bypass that policy. Re-run only after resolving the legitimate approval gate; require all three exact-SHA conclusions to be `success`.
  - Backend (`0447a8f`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50308545602
  - Sportsbook (`0447a8f`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50308545605
  - Soccer v4 (`0447a8f`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50308545569
  - Backend (`19b914d`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50309465188
  - Sportsbook (`19b914d`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50309465268
  - Soccer v4 (`19b914d`): https://github.com/rajawali50121-cpu/gasterus-v3/actions/runs/50309465238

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
- Evidence: the immutable and branch preview hostnames failed local DNS resolution:
  - `381aebce.gasterus-v3.pages.dev`
  - `chore-prepare-gasterus-deplo.gasterus-v3.pages.dev`
- The latest Pages status context reports a successful deployment on SHA `0447a8f`, Preview URL `https://4ad0d577.gasterus-v3.pages.dev`; that hostname also failed local DNS resolution. Railway staging API `/healthz` and `/ready` host lookups also failed from this environment.
- Impact: Pages runtime response, Pages function handling, backend origin, and Railway log correlation cannot be tested from this environment.
- Required evidence: owner-accessible DNS resolution from an independent network and an authorized runtime/log connector. A deployment status alone is not request/response evidence.
- No DNS or production domain change was made.

### GL-003 Staging database isolation

- Status: `BLOCKED`
- Required evidence: Railway staging project/environment/service identity; runtime PostgreSQL metadata; API and worker database identity; staging Redis identity; migration history; and proof that no staging service uses production.
- Current limitation: Railway/Supabase/PostgreSQL/Redis CLIs and credentials are unavailable in this execution environment.
- Impact: synthetic member and virtual ticket creation remains prohibited.
- Read-only procedure:
  1. Confirm the staging Supabase project ref from the Supabase Dashboard and the Railway staging project/environment/service IDs. Record the production project ref separately as a deny-list comparison.
  2. From the running API service's own runtime connection (not a laptop or a fresh dashboard connection), issue:
     ```sql
     SELECT current_database() AS database_name,
            inet_server_addr()::text AS server_address,
            inet_server_port() AS server_port,
            current_setting('server_version') AS server_version;
     SELECT version, applied_at FROM public.schema_migrations ORDER BY applied_at DESC LIMIT 10;
     ```
     Do not print or copy `DATABASE_URL`, username/password, or full connection strings.
  3. Repeat the same query through the running Soccer worker's own configured database connection. Compare database name, intended Supabase project identity, and migration rows. From the staging database, where permissions allow, inspect the existing runtime sessions:
     ```sql
     SELECT datname, application_name, state, count(*) AS connections
     FROM pg_stat_activity
     WHERE application_name IN ('gasterus-core', 'gasterus-sportsbook-worker')
     GROUP BY datname, application_name, state
     ORDER BY datname, application_name, state;
     ```
     The API and worker application names are set in `backend/src/db.js` and `backend/src/sportsbook-next/db.js`. Both must appear on the verified staging project/database; no production project identity may appear.
  4. Capture only the redacted result, timestamp, service/deployment ID, environment ID, and database project ref. If server address/port is a pooler endpoint, corroborate the project ref through the Supabase Dashboard; do not treat an env-var name or `current_database()` alone as proof.
  5. Confirm the API and worker runtime health/connection logs show database connected, with deployment IDs matching the services above. Read migration history only; do not run migrations as part of this verification.
- Owner action: run this procedure using read-only runtime access and attach redacted output. If `pg_stat_activity` visibility is restricted, use the authorized database monitoring view and show the two application names connecting to the same staging project.

### GL-004 Staging Redis isolation

- Status: `BLOCKED`
- Required evidence: safe staging Redis identity and same-Redis evidence for API/worker.
- Impact: queue, lease, and global 1-QPS isolation not runtime-proven.
- Read-only procedure: through each running service's existing Redis client (API and Soccer worker), issue `PING` and read `INFO server` (and `INFO replication` if supported). Compare `redis_version`, `redis_mode`, `run_id` and the non-secret endpoint identity reported by the service configuration. Do not print `REDIS_URL`, credentials, or raw environment dumps. For a managed proxy/cluster where node `run_id` differs, have the owner verify both runtime endpoints map to the same staging Redis resource in Railway and use its supported cluster identity/health panel. Confirm a staging resource identity distinct from production.
- Owner action: capture redacted command output, Railway service/environment/resource IDs, timestamp, and the same identity from both runtime clients. `PING` alone proves reachability, not isolation.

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

## 2.2 Latest owner/runtime probes and staging deployment

- PR checks for SHA `0447a8f` report Cloudflare Pages, Railway staging API, and Railway staging Soccer worker deployment contexts as `pass`.
- Cloudflare reported Preview deployment ID `4ad0d577-eade-4e5d-a11e-ccf8023bc025`. Railway staging status contexts link API reference `4617d838-8f96-4fd8-a736-cde21b8c7136` and Soccer worker reference `f167623b-88a3-4f2e-8fb9-05236a30b194`.
- Read-only `curl` probes from this execution environment failed DNS resolution for the current Pages Preview host and `gasterus-api-staging.up.railway.app`; no HTTP response or request correlation ID was obtained.
- The successful external deployment contexts resulted from the normal PR branch integration after the documentation/test push; no production deployment was requested or observed.
- No request was sent to OWNER or MEMBER endpoints because DNS resolution failed before a request could reach Cloudflare. No secret rotation or routing change was made.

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

1. For the three run URLs in §2.1, review/approve only if GitHub explicitly requests it and the exact code is expected; otherwise inspect repository/org Actions settings and identify the specific policy returning `action_required`. Preserve the policy and do not bypass it. Confirm all three runs are `success` on the same current SHA.
2. Resolve and verify the current Preview and staging API DNS from an owner-controlled network. Confirm without revealing values that Preview `BACKEND_URL` targets the intended staging API and `ADMIN_PROXY_SECRET` is bound server-side.
3. Issue one harmless no-session `GET /api/owner/me` request with a unique request/correlation ID. Capture the Cloudflare `cf-ray` (or equivalent), timestamp, status, and exact path. Correlate that same request in Pages and Railway logs to identify which layer returned 404.
4. If backend receives the request and its internal proxy auth accepts it, no OWNER session should yield `401 AUTH_REQUIRED`; if it returns 404, inspect correlation evidence before changing any route/secret. Do not rotate secrets unless a mismatch is proven.
5. Execute the read-only PostgreSQL and Redis procedures in GL-003 and GL-004. Provide safe Railway/Supabase project/environment/resource identities, service deployment IDs, runtime health, and migration history.
6. Verify staging ledger read-only reconciliation; only proceed to test tickets after GL-001/GL-003/GL-004 pass and cleanup is reviewed.
7. Provide backup existence and perform an isolated restore in a non-active target.
8. Audit/authorize production recovery only after staging evidence is complete. Confirm production DB/Redis, service health, schema, monitoring, betting OFF, settlement policy, and rollback plan.

## 6. Rollback and residual risk

- Code rollback: remove/omit test-only commit or revert only the test file if PR scope is later reduced.
- Deployment rollback: Pages Preview and Railway staging deployment contexts report success on `0447a8f`; no production deployment was initiated. Runtime health could not be checked because DNS resolution failed.
- Staging rollback: no explicit infrastructure action was performed in this follow-up. Deployment integration ran for the PR head; no database, member, balance, or ledger action was performed.
- Production rollback: no production change was made; owner retains the staged-delete state and must not authorize forced recovery based on this report.
- Residual risk: OWNER runtime auth, database/Redis isolation, live provider entitlement, staging HTTP E2E, restore, and current production health are all unresolved.

## 7. Final decision

`NOT GO-LIVE READY`

## Phase 0 write-access verification

- 2026-12-19: harmless documentation-only write test on PR #211 branch. This line is the write-test artifact; it does not change application code or runtime configuration.
