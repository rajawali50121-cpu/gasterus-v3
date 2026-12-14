import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDailySportEventMarkets } from "../src/sportsbook-next/normalize.js";
import { normalizeRegularV1DailySchedule } from "../src/sportsbook-next/regular-v1-normalize.js";
import { mergeRegularV1CompetitionMetadata } from "../src/sportsbook-next/public-feed.js";

const fetchedAt = "2026-12-14T00:00:00.000Z";

test("Prematch V2 projects category and competition names from sport_event_context", () => {
  const [event] = normalizeDailySportEventMarkets({
    generated_at: fetchedAt,
    sport_events: [{
      sport_event: {
        id: "sr:sport_event:1001",
        start_time: "2026-12-15T12:00:00Z",
        status: "not_started",
        competitors: []
      },
      sport_event_context: {
        category: { id: "sr:category:1", name: "England" },
        competition: { id: "sr:competition:17", name: "Premier League" }
      },
      markets: []
    }]
  }, "sr:sport:1", fetchedAt);
  assert.equal(event.competition, "England · Premier League");
  assert.equal(event.competitionId, "sr:competition:17");
});

test("Regular V1 uses competition/tournament name and category fallback without losing the competition ID", () => {
  const [event] = normalizeRegularV1DailySchedule({
    generated_at: fetchedAt,
    sport_events: [{
      sport_event: {
        id: "sr:match:1002",
        scheduled: "2026-12-15T12:00:00Z",
        status: "not_started",
        start_time_tbd: false,
        competitors: [],
        tournament: { id: "sr:tournament:8", name: "National Cup" }
      },
      sport_event_context: {
        category: { id: "sr:category:44", name: "Indonesia" }
      },
      markets: []
    }]
  }, "sr:sport:1", "2026-12-15", fetchedAt);
  assert.equal(event.competition, "Indonesia · National Cup");
  assert.equal(event.competitionId, "sr:tournament:8");
});

test("Regular V1 falls back to category and neutral label only when provider names are absent", () => {
  const [categoryOnly] = normalizeRegularV1DailySchedule({
    generated_at: fetchedAt,
    sport_events: [{
      sport_event: {
        id: "sr:match:1003",
        scheduled: "2026-12-15T12:00:00Z",
        status: "not_started",
        start_time_tbd: false,
        competitors: []
      },
      sport_event_context: { category: { id: "sr:category:1", name: "England" } },
      markets: []
    }]
  }, "sr:sport:1", "2026-12-15", fetchedAt);
  const [missing] = normalizeRegularV1DailySchedule({
    generated_at: fetchedAt,
    sport_events: [{
      sport_event: {
        id: "sr:match:1004",
        scheduled: "2026-12-15T12:00:00Z",
        status: "not_started",
        start_time_tbd: false,
        competitors: []
      },
      markets: []
    }]
  }, "sr:sport:1", "2026-12-15", fetchedAt);
  assert.equal(categoryOnly.competition, "England");
  assert.equal(categoryOnly.competitionId, null);
  assert.equal(missing.competition, "Kompetisi belum tersedia");
  assert.equal(missing.competitionId, null);
});

test("Regular V1 metadata fills only empty FT competition fields and preserves valid FT identity", () => {
  const completed = mergeRegularV1CompetitionMetadata(
    { id: "event", competition: "", competitionId: "" },
    { competition: "England · Premier League", competitionId: "sr:competition:17" }
  );
  assert.equal(completed.competition, "England · Premier League");
  assert.equal(completed.competitionId, "sr:competition:17");

  const preserved = mergeRegularV1CompetitionMetadata(
    { id: "event", competition: "La Liga", competitionId: "sr:competition:28" },
    { competition: "England · Premier League", competitionId: "sr:competition:17" }
  );
  assert.equal(preserved.competition, "La Liga");
  assert.equal(preserved.competitionId, "sr:competition:28");

  const neutral = mergeRegularV1CompetitionMetadata(
    { id: "event", competition: null, competitionId: null },
    { competition: "Kompetisi belum tersedia", competitionId: null }
  );
  assert.equal(neutral.competition, "Kompetisi belum tersedia");
  assert.equal(neutral.competitionId, null);
});
