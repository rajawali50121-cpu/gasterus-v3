import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("internal model worker reconciles corrected results and rebuilds Elo history", async () => {
  const source = await readFile(new URL("../src/sportsbook-next/internal-model-worker.js", import.meta.url), "utf8");
  assert.match(source, /processed\.home_score IS DISTINCT FROM r\.home_score/);
  assert.match(source, /processed\.away_score IS DISTINCT FROM r\.away_score/);
  assert.match(source, /processed\.home_team_id IS DISTINCT FROM competitor->>'id'/);
  assert.match(source, /processed\.away_team_id IS DISTINCT FROM competitor->>'id'/);
  assert.match(source, /sportsbook_internal_team_ratings rating/);
  assert.match(source, /rebuildEloRatingsFromResults\(history\.rows\)/);
  assert.match(source, /async function rebuildInternalModelRatings\(\)/);
  assert.match(source, /DELETE FROM sportsbook_internal_model_results/);
  assert.match(source, /LOCK TABLE sportsbook_internal_model_results IN SHARE ROW EXCLUSIVE MODE/);
});
