import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createClient } from "redis";
import { pool, tx, closeDatabase } from "../src/db.js";
import { ensureSystemAccounts } from "../src/ledger.js";

const enabled = process.env.WORKER_SHUTDOWN_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL) && Boolean(process.env.REDIS_URL);
const delay = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

async function waitFor(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(message);
}

function startWorker(env) {
  const child = spawn(process.execPath, ["src/worker.js"], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, ...env, NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const exit = new Promise(resolvePromise => {
    child.once("exit", (code, signal) => resolvePromise({ code, signal }));
  });
  return { child, exit, get output() { return output; } };
}

test("settlement worker preserves an in-flight job after timeout, recovers it, and exits cleanly when idle", {
  skip: !enabled,
  timeout: 90_000
}, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const userId = randomUUID();
  const runId = randomUUID();
  const queueName = `gasterus:shutdown-test:${suffix}`;
  const processingQueue = `${queueName}:processing`;
  const heartbeatKey = `${queueName}:heartbeat`;
  const period = `shutdown-${suffix.slice(0, 12)}`;
  const redis = createClient({ url: process.env.REDIS_URL });
  redis.on("error", () => {});
  let blocker;
  let firstWorker;
  let secondWorker;
  let closeFailureWorker;
  let aclUser;
  let closeFailureQueue;
  let closeFailureHeartbeat;
  let marketId;

  try {
    await redis.connect();
    await tx(async client => ensureSystemAccounts(client));
    await pool.query(
      "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
      [userId, `worker-shutdown-${suffix}`, "integration-test-only"]
    );
    const market = await pool.query(
      `INSERT INTO markets(
         slug,code,name,result,category,provider_path,source_key,sort_order,status,verification_status
       ) VALUES($1,$2,$3,'0000','other',$4,$5,999,'open','VERIFIED') RETURNING id`,
      [`worker-shutdown-${suffix}`, `WS${suffix.slice(0, 8)}`, "Worker Shutdown Integration",
        `integration/worker-shutdown/${suffix}`, `worker-shutdown:${suffix}`]
    );
    marketId = market.rows[0].id;
    await pool.query(
      `INSERT INTO settlement_runs(
         id,market_id,period,result_value,mode,status,requested_by
       ) VALUES($1,$2,$3,'1234','SETTLE','QUEUED',$4)`,
      [runId, marketId, period, userId]
    );

    blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM settlement_runs WHERE id=$1 FOR UPDATE", [runId]);
    await redis.rPush(queueName, JSON.stringify({ runId, marketId, period, mode: "SETTLE" }));

    const workerEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      REDIS_URL: process.env.REDIS_URL,
      QUEUE_NAME: queueName,
      WORKER_HEARTBEAT_KEY: heartbeatKey,
      WORKER_HEARTBEAT_MAX_AGE_SECONDS: "30",
      LOCK_TTL_MS: "5000",
      TOTO_AUTO_SETTLEMENT_ENABLED: "false",
      PG_POOL_MAX: "5"
    };
    firstWorker = startWorker(workerEnv);
    await waitFor(async () => {
      const processing = await redis.lLen(processingQueue);
      const waiting = await pool.query(
        `SELECT EXISTS(
           SELECT 1 FROM pg_stat_activity
           WHERE datname=current_database()
             AND wait_event_type='Lock'
             AND query LIKE '%SELECT * FROM settlement_runs WHERE id=$1 FOR UPDATE%'
         ) AS waiting`
      );
      return processing === 1 && waiting.rows[0].waiting;
    }, 15_000, "Worker never reached the locked settlement row.");

    firstWorker.child.kill("SIGTERM");
    await delay(100);
    firstWorker.child.kill("SIGTERM");
    const timedOutExit = await Promise.race([
      firstWorker.exit,
      delay(12_000).then(() => { throw new Error("Worker did not exit after shutdown timeout."); })
    ]);
    assert.equal(timedOutExit.code, 1, firstWorker.output);
    assert.equal(await redis.lLen(processingQueue), 1, "In-flight queue payload must remain recoverable.");

    await blocker.query("ROLLBACK");
    blocker.release();
    blocker = null;

    secondWorker = startWorker(workerEnv);
    await waitFor(async () => {
      const run = await pool.query("SELECT status FROM settlement_runs WHERE id=$1", [runId]);
      const processing = await redis.lLen(processingQueue);
      return run.rows[0]?.status === "SUCCESS" && processing === 0;
    }, 30_000, "Restart did not recover and complete the unfinished settlement job.");
    const audit = await pool.query(
      `SELECT COUNT(*)::int AS count FROM audit_logs
       WHERE target_type='SETTLEMENT_RUN' AND target_id=$1 AND action='SETTLEMENT_EXECUTED'`,
      [runId]
    );
    assert.equal(Number(audit.rows[0].count), 1, "Recovered settlement must be audited exactly once.");

    await waitFor(async () => {
      const clients = String(await redis.sendCommand(["CLIENT", "LIST"]));
      return clients.split(/\\r?\\n/).some(line => /flags=b/.test(line) && /cmd=brpoplpush/.test(line));
    }, 10_000, "Idle worker did not enter the expected blocking queue wait.");

    const heartbeatBeforeDisconnect = await redis.get(heartbeatKey);
    const testClientId = Number(await redis.sendCommand(["CLIENT", "ID"]));
    const clientList = String(await redis.sendCommand(["CLIENT", "LIST"]));
    const workerClientIds = clientList.split(/\r?\n/)
      .map(line => Number(line.match(/(?:^| )id=(\d+)/)?.[1]))
      .filter(id => Number.isSafeInteger(id) && id > 0 && id !== testClientId);
    assert.ok(workerClientIds.length > 0, "Worker Redis connection should be visible for disconnect test.");
    for (const id of workerClientIds) {
      await redis.sendCommand(["CLIENT", "KILL", "ID", String(id)]);
    }
    await waitFor(async () => {
      const heartbeatAfterDisconnect = await redis.get(heartbeatKey);
      return secondWorker.child.exitCode === null &&
        heartbeatAfterDisconnect && heartbeatAfterDisconnect !== heartbeatBeforeDisconnect;
    }, 25_000, "Worker did not reconnect to Redis and refresh its heartbeat after a transient disconnect.");

    secondWorker.child.kill("SIGTERM");
    const idleExit = await Promise.race([
      secondWorker.exit,
      delay(12_000).then(() => { throw new Error("Idle worker did not shut down cleanly."); })
    ]);
    assert.equal(idleExit.code, 0, secondWorker.output);

    aclUser = `worker_${suffix.slice(0, 16)}`;
    const aclPassword = `pw_${suffix}`;
    closeFailureQueue = `${queueName}:redis-close-failure`;
    closeFailureHeartbeat = `${heartbeatKey}:redis-close-failure`;
    await redis.sendCommand([
      "ACL", "SETUSER", aclUser, "on", `>${aclPassword}`, "allcommands", "allkeys", "-quit"
    ]);
    closeFailureWorker = startWorker({
      ...workerEnv,
      REDIS_URL: `redis://${aclUser}:${aclPassword}@127.0.0.1:6379/0`,
      QUEUE_NAME: closeFailureQueue,
      WORKER_HEARTBEAT_KEY: closeFailureHeartbeat
    });
    await waitFor(() => redis.get(closeFailureHeartbeat), 10_000, "Worker with restricted Redis QUIT permission did not become ready.");
    closeFailureWorker.child.kill("SIGTERM");
    const closeFailureExit = await Promise.race([
      closeFailureWorker.exit,
      delay(12_000).then(() => { throw new Error("Worker did not finish shutdown after Redis QUIT was denied."); })
    ]);
    assert.equal(closeFailureExit.code, 0, closeFailureWorker.output);
    assert.match(closeFailureWorker.output, /Redis close unavailable/);
    await redis.sendCommand(["ACL", "DELUSER", aclUser]);
    await redis.del(closeFailureQueue, `${closeFailureQueue}:processing`, closeFailureHeartbeat);
  } finally {
    if (blocker) {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
    for (const worker of [firstWorker, secondWorker, closeFailureWorker]) {
      if (worker && worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill("SIGKILL");
      }
    }
    if (aclUser) await redis.sendCommand(["ACL", "DELUSER", aclUser]).catch(() => {});
    await redis.del(queueName, processingQueue, heartbeatKey, closeFailureQueue, closeFailureHeartbeat, `${closeFailureQueue}:processing`).catch(() => {});
    if (runId) await pool.query("DELETE FROM settlement_runs WHERE id=$1", [runId]).catch(() => {});
    if (marketId) await pool.query("DELETE FROM markets WHERE id=$1", [marketId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id=$1", [userId]).catch(() => {});
    if (redis.isOpen) await redis.quit().catch(() => {});
    await closeDatabase().catch(() => {});
  }
});
