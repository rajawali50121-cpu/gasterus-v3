import test from "node:test";
import assert from "node:assert/strict";
import { assertSportradarCycleBudget } from "../src/sportsbook-next/worker.js";

test("provider request cap allows requests below the cycle limit", () => {
  assert.doesNotThrow(() => assertSportradarCycleBudget(
    { cycleCalls: 3 },
    { maxCallsPerCycle: 4 }
  ));
});

test("provider request cap rejects before another quota reservation", () => {
  assert.throws(
    () => assertSportradarCycleBudget({ cycleCalls: 4 }, { maxCallsPerCycle: 4 }),
    error => error.code === "SPORTRADAR_CYCLE_BUDGET_EXHAUSTED"
  );
});

test("provider request cap rejects invalid configuration", () => {
  assert.throws(
    () => assertSportradarCycleBudget({ cycleCalls: 0 }, { maxCallsPerCycle: 0 }),
    error => error.message === "SPORTRADAR_CYCLE_BUDGET_CONFIG_INVALID"
  );
});
