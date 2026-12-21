import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("internal model worker suspends generic cold-start markets before publishing baseline-backed markets", async () => {
  const source = await readFile(new URL("../src/sportsbook-next/internal-model-worker.js", import.meta.url), "utf8");
  assert.match(source, /shouldShadowColdStartFixture/);
  assert.match(source, /if\(coldStart&&!baseline\)/);
  assert.match(source, /coldStartEventIds\.add\(event\.provider_event_id\)/);
  assert.match(source, /UPDATE sportsbook_internal_markets[\s\S]*status='SUSPENDED'[\s\S]*odds_origin='MODEL'/);
  assert.match(source, /UPDATE sportsbook_internal_selections[\s\S]*status='CLOSED'/);
});
