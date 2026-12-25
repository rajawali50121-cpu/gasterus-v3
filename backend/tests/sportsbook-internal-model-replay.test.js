import test from "node:test";
import assert from "node:assert/strict";
import {
  buildChronologicalEloReplay, parseInternalModelTeamPair, VERIFIED_RESULTS_SQL
} from "../src/sportsbook-next/internal-model-replay.js";

function match({ id, date, homeId, awayId, homeScore, awayScore, status = "closed", verified = true }) {
  return {
    provider_event_id: "sr:sport_event:" + id,
    scheduled_at: date,
    event_status: status,
    verified,
    home_score: homeScore,
    away_score: awayScore,
    result_payload: {
      soccer_v4: {
        score_period: "NORMAL_TIME",
        validation_required: false,
        decided_by_fed: false,
        scout_abandoned: false
      }
    },
    provider_payload: {
      sport_event: {
        competitors: [
          { id: "sr:competitor:" + homeId, name: "Team " + homeId, qualifier: "home" },
          { id: "sr:competitor:" + awayId, name: "Team " + awayId, qualifier: "away" }
        ]
      }
    }
  };
}

test("database replay source is hard-scoped to Premier League", () => {
  assert.match(VERIFIED_RESULTS_SQL, /e\\.competition_id='sr:competition:17'/);
});

test("chronological Elo replay sorts matches before applying ratings", () => {
  const rows = [
    match({ id: 3, date: "2026-01-03T12:00:00Z", homeId: 11, awayId: 33, homeScore: 0, awayScore: 1 }),
    match({ id: 1, date: "2026-01-01T12:00:00Z", homeId: 11, awayId: 22, homeScore: 2, awayScore: 0 }),
    match({ id: 2, date: "2026-01-02T12:00:00Z", homeId: 22, awayId: 33, homeScore: 1, awayScore: 0 })
  ];
  const replay = buildChronologicalEloReplay(rows);
  assert.deepEqual(replay.results.map(row => row.providerEventId), [
    "sr:sport_event:1", "sr:sport_event:2", "sr:sport_event:3"
  ]);
  assert.equal(replay.results[0].homeEloBefore, 1500);
  assert.equal(replay.results[0].awayEloBefore, 1500);
  assert.equal(replay.ratings.length, 3);
  assert.equal(replay.ratings.reduce((sum, row) => sum + row.matchesPlayed, 0), 6);
  assert.deepEqual(replay.skipped, []);
});

test("chronological Elo replay uses stable competitor IDs and deduplicates event aliases", () => {
  const original = match({
    id: 10, date: "2026-01-01T12:00:00Z", homeId: 11, awayId: 22,
    homeScore: 1, awayScore: 0
  });
  const alias = { ...original, provider_event_id: "sr:match:10" };
  const replay = buildChronologicalEloReplay([original, alias]);
  assert.equal(replay.results.length, 1);
  assert.equal(replay.ratings.length, 2);
  assert.equal(parseInternalModelTeamPair(original).home.id, "sr:competitor:11");
});

test("chronological Elo replay excludes unverified, non-regulation and malformed rows", () => {
  const valid = match({
    id: 20, date: "2026-01-01T12:00:00Z", homeId: 11, awayId: 22,
    homeScore: 1, awayScore: 0
  });
  const unverified = match({
    id: 21, date: "2026-01-02T12:00:00Z", homeId: 11, awayId: 22,
    homeScore: 1, awayScore: 0, verified: false
  });
  const extraTime = {
    ...match({
      id: 22, date: "2026-01-03T12:00:00Z", homeId: 11, awayId: 22,
      homeScore: 1, awayScore: 0
    }),
    result_payload: { soccer_v4: { score_period: "EXTRA_TIME" } }
  };
  const replay = buildChronologicalEloReplay([valid, unverified, extraTime]);
  assert.equal(replay.results.length, 1);
  assert.equal(replay.skipped.length, 2);
  assert.equal(replay.ratings[0].matchesPlayed, 1);
});

test("chronological Elo replay rejects competitors without canonical Sportradar IDs", () => {
  const row = match({
    id: 30, date: "2026-01-01T12:00:00Z", homeId: 11, awayId: 22,
    homeScore: 1, awayScore: 0
  });
  row.provider_payload.sport_event.competitors[0].id = null;
  const replay = buildChronologicalEloReplay([row]);
  assert.equal(replay.results.length, 0);
  assert.equal(replay.ratings.length, 0);
  assert.deepEqual(replay.skipped, ["sr:sport_event:30"]);
  assert.equal(parseInternalModelTeamPair(row), null);
});
