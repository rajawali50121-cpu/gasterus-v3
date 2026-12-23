import test from "node:test";
import assert from "node:assert/strict";
import {
  assertFreshInternalFixture,
  assertMarketAcceptingBets,
  createAutoBetstop,
  evaluateOddsMovement
} from "../src/sportsbook-next/internal-odds-engine.js";

// Deterministic, offline-only feed harness. It deliberately does not import the
// Sportradar client, Redis, PostgreSQL, or any production worker.
const EVENT_ID = "sr:sport_event:990000001";
const MAX_AGE_SECONDS = 900;
const HEARTBEAT_TIMEOUT_MS = 20_000;
const MAX_MOVEMENT_BPS = 2_000;

function makeFeedHarness({ now }) {
  let state = "SUSPENDED";
  let snapshotAt = null;
  let providerGeneratedAt = null;
  let lastHeartbeatAt = null;
  let selections = [
    { key: "HOME", oddsDecimal: "2.0000" },
    { key: "DRAW", oddsDecimal: "3.5000" },
    { key: "AWAY", oddsDecimal: "4.0000" }
  ];
  let betstop = null;

  function isFresh(timestamp, currentTime) {
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) &&
      parsed <= currentTime + 60_000 &&
      currentTime - parsed <= MAX_AGE_SECONDS * 1000;
  }

  function checkHealth(currentTime) {
    if (!Number.isFinite(currentTime)) throw new Error("SIMULATION_TIME_INVALID");
    const heartbeatFresh = Number.isFinite(lastHeartbeatAt) &&
      currentTime - lastHeartbeatAt <= HEARTBEAT_TIMEOUT_MS;
    if (!heartbeatFresh || !isFresh(snapshotAt, currentTime) ||
        !isFresh(providerGeneratedAt, currentTime)) {
      state = "SUSPENDED";
    }
    return state;
  }

  function ingestSnapshot(snapshot, currentTime = now) {
    snapshotAt = snapshot?.snapshotAt ?? null;
    providerGeneratedAt = snapshot?.providerGeneratedAt ?? null;
    if (Number.isFinite(Date.parse(snapshot?.heartbeatAt))) {
      lastHeartbeatAt = Date.parse(snapshot.heartbeatAt);
    }
    const complete = snapshot?.snapshotComplete === true;
    const healthy = complete &&
      isFresh(snapshotAt, currentTime) &&
      isFresh(providerGeneratedAt, currentTime) &&
      Number.isFinite(lastHeartbeatAt) &&
      currentTime - lastHeartbeatAt <= HEARTBEAT_TIMEOUT_MS;
    state = healthy ? "REVALIDATING" : "SUSPENDED";
    return state;
  }

  function receiveHeartbeat(timestamp) {
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed)) {
      state = "SUSPENDED";
      return state;
    }
    lastHeartbeatAt = parsed;
    return state;
  }

  function applyReprice(nextSelections, currentTime = now) {
    if (checkHealth(currentTime) === "SUSPENDED") {
      return { applied: false, reason: "FEED_UNHEALTHY" };
    }
    if (state !== "REVALIDATING" && state !== "ACTIVE") {
      return { applied: false, reason: "MARKET_NOT_REVALIDATABLE" };
    }
    const movement = evaluateOddsMovement({
      previousSelections: selections,
      nextSelections,
      maxMovementBps: MAX_MOVEMENT_BPS
    });
    if (!movement.allowed) {
      state = "SUSPENDED";
      return { applied: false, reason: "ODDS_MOVEMENT_LIMIT", movement };
    }
    selections = nextSelections.map(row => ({ ...row }));
    state = "ACTIVE";
    return { applied: true, movement };
  }

  function suspendForIncident(incidentType, reason, timestamp) {
    betstop = createAutoBetstop({
      eventId: EVENT_ID,
      incidentType,
      reason,
      now: timestamp
    });
    state = "SUSPENDED";
    return betstop;
  }

  function canAccept(currentTime = now) {
    if (checkHealth(currentTime) !== "ACTIVE" || betstop?.active === true) {
      return false;
    }
    try {
      assertFreshInternalFixture({
        snapshotAt,
        providerGeneratedAt,
        maxAgeSeconds: MAX_AGE_SECONDS,
        now: currentTime
      });
      assertMarketAcceptingBets({
        marketActive: true,
        eventStatus: "not_started",
        betstopActive: false,
        oddsStatus: "ACTIVE",
        oddsExpiresAt: new Date(currentTime + 30_000).toISOString(),
        now: currentTime
      });
      return true;
    } catch {
      return false;
    }
  }

  return {
    get state() { return state; },
    get selections() { return selections.map(row => ({ ...row })); },
    get betstop() { return betstop; },
    checkHealth,
    ingestSnapshot,
    receiveHeartbeat,
    applyReprice,
    suspendForIncident,
    canAccept
  };
}

function healthySnapshot(now) {
  const stamp = new Date(now).toISOString();
  return {
    snapshotComplete: true,
    snapshotAt: stamp,
    providerGeneratedAt: stamp,
    heartbeatAt: stamp
  };
}

test("offline feed simulation suspends market when heartbeat expires", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const feed = makeFeedHarness({ now });
  assert.equal(feed.ingestSnapshot(healthySnapshot(now)), "REVALIDATING");
  assert.equal(feed.applyReprice(feed.selections, now).applied, true);
  assert.equal(feed.canAccept(now), true);

  const afterTimeout = now + HEARTBEAT_TIMEOUT_MS + 1;
  assert.equal(feed.checkHealth(afterTimeout), "SUSPENDED");
  assert.equal(feed.canAccept(afterTimeout), false);
});

test("offline recovery requires a complete fresh snapshot and a new price before reopening", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const feed = makeFeedHarness({ now });
  feed.ingestSnapshot(healthySnapshot(now));
  feed.applyReprice(feed.selections, now);

  const recoveryTime = now + HEARTBEAT_TIMEOUT_MS + 5_000;
  feed.receiveHeartbeat(new Date(recoveryTime).toISOString());
  assert.equal(feed.ingestSnapshot(healthySnapshot(recoveryTime), recoveryTime), "REVALIDATING");
  assert.equal(feed.canAccept(recoveryTime), false,
    "a recovered feed must not reopen a market before a fresh reprice");
  assert.equal(feed.applyReprice(feed.selections, recoveryTime).applied, true);
  assert.equal(feed.state, "ACTIVE");
  assert.equal(feed.canAccept(recoveryTime), true);
});

test("offline feed simulation refuses stale or incomplete recovery snapshots", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const feed = makeFeedHarness({ now });
  const stale = healthySnapshot(now - (MAX_AGE_SECONDS + 1) * 1000);
  assert.equal(feed.ingestSnapshot(stale, now), "SUSPENDED");
  assert.equal(feed.applyReprice(feed.selections, now).applied, false);

  const incomplete = { ...healthySnapshot(now), snapshotComplete: false };
  assert.equal(feed.ingestSnapshot(incomplete, now), "SUSPENDED");
  assert.equal(feed.canAccept(now), false);
});

test("offline odds movement simulation accepts bounded movement and suspends a price jump", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const feed = makeFeedHarness({ now });
  feed.ingestSnapshot(healthySnapshot(now));
  assert.equal(feed.applyReprice(feed.selections, now).applied, true);

  const bounded = [
    { key: "HOME", oddsDecimal: "2.2000" },
    { key: "DRAW", oddsDecimal: "3.4000" },
    { key: "AWAY", oddsDecimal: "4.1000" }
  ];
  assert.equal(feed.applyReprice(bounded, now).applied, true);
  assert.equal(feed.canAccept(now), true);

  const jump = [
    { key: "HOME", oddsDecimal: "2.8000" },
    { key: "DRAW", oddsDecimal: "3.4000" },
    { key: "AWAY", oddsDecimal: "4.1000" }
  ];
  const result = feed.applyReprice(jump, now);
  assert.equal(result.applied, false);
  assert.equal(result.reason, "ODDS_MOVEMENT_LIMIT");
  assert.equal(feed.state, "SUSPENDED");
  assert.equal(feed.canAccept(now), false);
});

test("offline incident simulation creates an idempotency-ready betstop and blocks acceptance", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const feed = makeFeedHarness({ now });
  feed.ingestSnapshot(healthySnapshot(now));
  feed.applyReprice(feed.selections, now);
  assert.equal(feed.canAccept(now), true);

  const stop = feed.suspendForIncident(
    "GOAL",
    "Synthetic goal event for offline test only",
    new Date(now).toISOString()
  );
  assert.equal(stop.eventId, EVENT_ID);
  assert.equal(stop.active, true);
  assert.equal(feed.state, "SUSPENDED");
  assert.equal(feed.canAccept(now), false);
});
