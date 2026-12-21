# Supabase staging backup and isolated restore runbook

Status: **procedure prepared; backup and restore NOT executed or verified**.

Target source: Supabase staging project `gasterus-core` (`vuyoctyyrnctetkpbvyw`).
Target restore: a separately created, isolated Supabase project only. **Never restore over the existing staging or production project.**

## Preconditions

- Schedule a quiet window and identify the exact source project in Supabase Dashboard before connecting.
- Install the Supabase CLI and Docker; use a current CLI version.
- Obtain the source and target Postgres connection strings from the Supabase Dashboard. Use the Session Pooler if the network is IPv4-only; otherwise use the documented Direct connection.
- Export connection strings only into the shell environment. Never put passwords in this file, Git, shell history, CI logs, or chat.
- Use encrypted storage controlled by the operator for the backup artifacts. Restrict file permissions and access.
- Record UTC start/end time, source project ref, CLI version, dump file sizes and SHA-256 checksums.

## 1. Create a logical backup

Run from a trusted workstation or secured Codespace. Do not run against an ambiguously selected project.

```bash
set -euo pipefail
umask 077

: "${SOURCE_DB_URL:?Set SOURCE_DB_URL from the intended Supabase staging connection string}"
BACKUP_DIR="gasterus-staging-backup-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"

supabase --version
supabase db dump --db-url "$SOURCE_DB_URL" --role-only -f "$BACKUP_DIR/roles.sql"
supabase db dump --db-url "$SOURCE_DB_URL" -f "$BACKUP_DIR/schema.sql"
supabase db dump --db-url "$SOURCE_DB_URL" --use-copy --data-only \
  -x "storage.buckets_vectors" -x "storage.vector_indexes" \
  -f "$BACKUP_DIR/data.sql"

test -s "$BACKUP_DIR/roles.sql"
test -s "$BACKUP_DIR/schema.sql"
test -s "$BACKUP_DIR/data.sql"
sha256sum "$BACKUP_DIR"/*.sql | tee "$BACKUP_DIR/SHA256SUMS"
```

The CLI's default schema dump excludes Supabase-managed schemas such as `auth` and `storage`, as well as extension-owned schemas. The data dump is separate; the commands above explicitly exclude the two storage vector tables named in Supabase's restore guide. This is therefore **not a full platform export**: Storage object bytes, Auth-managed schema contents, project settings, Edge Function secrets, and external service secrets need separate, explicitly planned handling. Do not claim they are backed up by these three SQL files.

If the project uses Supabase Vault or column encryption, stop and include the required encryption root key handling from the official Supabase restore guide before proceeding. Do not place that key in the backup folder unencrypted.

After checksum verification, encrypt the backup using the organization's approved encryption process and copy it to an access-controlled off-site location. Keep the plaintext working copy only as long as needed, then securely remove it according to the operator's retention policy.

## 2. Prepare an isolated restore target

- Create a **new, isolated Supabase project** with suitable region and capacity; do not select the existing `gasterus-core` staging project or any production project.
- Enable required non-default Postgres extensions before restoring.
- Obtain its connection string and export it as `TARGET_DB_URL`.
- Confirm the target project ref is different from the source ref. Record both refs in the restore log.
- Do not connect Railway API or worker services to this restore target.

## 3. Restore into the isolated target

First inspect `roles.sql` for Supabase-managed role statements. Follow the current Supabase CLI restore guide for any role-grant conflicts; never blindly edit or force role grants.

Before schema restoration, preserve least-privilege defaults on the target:

```sql
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
```

Then restore using the official CLI guide's ordered `psql` flow (roles, schema, disable user triggers for data import, data). Use only the isolated target connection string:

```bash
set -euo pipefail
: "${TARGET_DB_URL:?Set TARGET_DB_URL to the newly created isolated project}"
psql "$TARGET_DB_URL" --single-transaction --set ON_ERROR_STOP=1 \
  --file "$BACKUP_DIR/roles.sql" \
  --file "$BACKUP_DIR/schema.sql" \
  --command 'SET session_replication_role = replica' \
  --file "$BACKUP_DIR/data.sql"
```

If restore fails, stop. Do not retry against the source or production database. Preserve the logs and diagnose the isolated target only.

## 4. Verification and evidence required

A restore is not proven by successful command exit alone. Capture and compare:

- SHA-256 checksums of all backup artifacts.
- Schema object inventory and migration ledger state.
- Critical table row counts, including users, wallet/ledger accounts, ledger transactions, ledger entries, sportsbook markets, selections, and tickets.
- Ledger invariants: every transaction balanced; no duplicate idempotency keys; no orphan entries.
- RLS enabled state and effective grants for `anon`, `authenticated`, and `service_role`.
- Required extensions, functions, triggers, indexes, and constraints.
- Application-level read-only smoke checks against the isolated target only.

Record each comparison with source/target counts and pass/fail. Do not copy isolated restore credentials into Railway. Do not create tickets, settle bets, or run wallet mutations as part of this restore test.

## 5. Acceptance gate

Mark backup/restore **PASS** only when all of the following exist:

1. Three non-empty SQL artifacts, checksums, encrypted off-site copy, and recorded source identity.
2. Restore completed into a distinct isolated project.
3. Critical schema, data, security, and ledger checks match the documented acceptance criteria.
4. Restore logs and evidence are retained with restricted access.

Otherwise status remains **BELUM TERBUKTI**. This runbook does not authorize or claim a backup, restore, staging mutation, or production operation.

## Official references

- Supabase Backup and Restore using the CLI: https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore
- Supabase Database Backups: https://supabase.com/docs/guides/platform/backups
- Supabase CLI `db dump`: https://supabase.com/docs/reference/cli/supabase-db-dump
