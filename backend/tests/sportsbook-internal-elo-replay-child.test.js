import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { runInternalEloReplayChild } from "../src/sportsbook-next/worker-supervisor.js";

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
