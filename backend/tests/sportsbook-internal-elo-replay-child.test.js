import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { runInternalEloReplayChild } from "../src/sportsbook-next/worker-supervisor.js";
import { assertStagingDatabaseIdentity } from "../src/sportsbook-next/replay-internal-elo.js";

test("chronological Elo replay remains disabled by default", async () => {
  let spawned = false;
  const result = await runInternalEloReplayChild({
    env: {},
    spawnProcess() { spawned = true; throw new Error("must not spawn"); }
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(spawned, false);
});

test("chronological Elo replay dry-run does not pass --apply", async () => {
  const child = new EventEmitter();
  let args;
  const promise = runInternalEloReplayChild({
    env: { SPORTSBOOK_INTERNAL_ELO_REPLAY_ENABLED: "true" },
    spawnProcess(_command, childArgs) {
      args = childArgs;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }
  });
  const result = await promise;
  assert.equal(args.includes("--apply"), false);
  assert.deepEqual(result, { ran: true, apply: false });
});

test("chronological Elo replay only passes --apply when explicitly enabled", async () => {
  const child = new EventEmitter();
  let args;
  const promise = runInternalEloReplayChild({
    env: {
      SPORTSBOOK_INTERNAL_ELO_REPLAY_ENABLED: "true",
      SPORTSBOOK_INTERNAL_ELO_REPLAY_APPLY: "true"
    },
    spawnProcess(_command, childArgs) {
      args = childArgs;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }
  });
  const result = await promise;
  assert.equal(args.includes("--apply"), true);
  assert.deepEqual(result, { ran: true, apply: true });
});

test("failed chronological Elo replay holds worker startup", async () => {
  const child = new EventEmitter();
  const promise = runInternalEloReplayChild({
    env: { SPORTSBOOK_INTERNAL_ELO_REPLAY_ENABLED: "true" },
    spawnProcess() {
      queueMicrotask(() => child.emit("exit", 1, null));
      return child;
    }
  });
  await assert.rejects(promise, /INTERNAL_ELO_REPLAY_CHILD_FAILED/);
});


test("staging replay identity accepts only the configured Supabase project", () => {
  const base = {
    DATABASE_PROVIDER: "supabase",
    SPORTSBOOK_INTERNAL_ELO_REPLAY_CONFIRM_STAGING: "true",
    SPORTSBOOK_INTERNAL_ELO_REPLAY_TARGET: "staging",
    SUPABASE_PROJECT_REF: "vuyoctyyrnctetkpbvyw"
  };
  const poolerUrl = new URL("postgresql://placeholder");
  poolerUrl.username = "postgres.vuyoctyyrnctetkpbvyw";
  poolerUrl.hostname = "aws-0-ap-southeast-1.pooler.supabase.com";
  poolerUrl.port = "6543";
  poolerUrl.pathname = "/postgres";
  assert.equal(assertStagingDatabaseIdentity({
    env: base, databaseUrl: poolerUrl.toString()
  }).projectRefMatch, true);
  const directUrl = new URL("postgresql://placeholder");
  directUrl.username = "postgres";
  directUrl.hostname = "db.vuyoctyyrnctetkpbvyw.supabase.co";
  directUrl.port = "5432";
  directUrl.pathname = "/postgres";
  assert.equal(assertStagingDatabaseIdentity({
    env: base, databaseUrl: directUrl.toString()
  }).projectRefMatch, true);
  const wrongUrl = new URL("postgresql://placeholder");
  wrongUrl.username = "postgres.abcdefghijklmnopqrst";
  wrongUrl.hostname = "aws-0-ap-southeast-1.pooler.supabase.com";
  wrongUrl.port = "6543";
  wrongUrl.pathname = "/postgres";
  assert.throws(() => assertStagingDatabaseIdentity({
    env: base, databaseUrl: wrongUrl.toString()
  }), /INTERNAL_ELO_REPLAY_DATABASE_IDENTITY_MISMATCH/);
  assert.throws(() => assertStagingDatabaseIdentity({
    env: {...base, SUPABASE_PROJECT_REF:"otherprojectref000000"},
    databaseUrl: "postgresql://postgres.vuyoctyyrnctetkpbvyw:secret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres"
  }), /INTERNAL_ELO_REPLAY_STAGING_CONFIRMATION_REQUIRED/);
});
