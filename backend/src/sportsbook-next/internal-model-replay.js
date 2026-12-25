import { query, tx } from "../db.js";
import { normalizeSportEventId } from "./results.js";
import { updateEloRatings } from "./internal-soccer-model.js";

const parseJson = value => {
  if (value && typeof value === "object") return value;
  try { return value ? JSON.parse(value) : {}; } catch { return {}; }
};

function teamFromEvent(event, qualifier) {
  const payload = parseJson(event?.provider_payload);
  const competitors = payload?.sport_event?.competitors;
  if (!Array.isArray(competitors)) return null;
  const team = competitors.find(item => String(item?.qualifier || "").toLowerCase() === qualifier);
  if (!team?.name) return null;
  const name = String(team.name).trim().slice(0, 180);
  const rawId = String(team.id || "").trim();
  if (!/^sr:competitor:\d+$/.test(rawId)) return null;
  return { id: rawId, name };
}

export function parseInternalModelTeamPair(event) {
  const home = teamFromEvent(event, "home");
  const away = teamFromEvent(event, "away");
  if (!home || !away || home.id === away.id) return null;
  return { home, away };
}

export function buildChronologicalEloReplay(rows) {
  if (!Array.isArray(rows)) throw new TypeError("INTERNAL_ELO_REPLAY_ROWS_INVALID");
  const ordered = [...rows].sort((a, b) => {
    const timeDelta = Date.parse(a?.scheduled_at) - Date.parse(b?.scheduled_at);
    if (!Number.isFinite(timeDelta)) return String(a?.provider_event_id || "").localeCompare(String(b?.provider_event_id || ""));
    return timeDelta || String(a?.provider_event_id || "").localeCompare(String(b?.provider_event_id || ""));
  });
  const ratings = new Map();
  const results = [];
  const skipped = [];
  const seen = new Set();

  for (const row of ordered) {
    const eventId = normalizeSportEventId(row?.provider_event_id);
    const resultPayload = parseJson(row?.result_payload);
    const resultMeta = parseJson(resultPayload?.soccer_v4);
    const scheduledAt = Date.parse(row?.scheduled_at);
    const homeScore = Number(row?.home_score);
    const awayScore = Number(row?.away_score);
    const pair = parseInternalModelTeamPair(row);

    if (!eventId || !Number.isFinite(scheduledAt) || seen.has(eventId) ||
        String(row?.event_status || "").toLowerCase() !== "closed" ||
        row?.verified !== true ||
        resultMeta.score_period !== "NORMAL_TIME" ||
        resultMeta.validation_required === true ||
        resultMeta.decided_by_fed === true ||
        resultMeta.scout_abandoned === true ||
        !Number.isSafeInteger(homeScore) || homeScore < 0 ||
        !Number.isSafeInteger(awayScore) || awayScore < 0 || !pair) {
      skipped.push(eventId || String(row?.provider_event_id || "unknown"));
      continue;
    }

    seen.add(eventId);
    const home = ratings.get(pair.home.id) || {
      teamId: pair.home.id, teamName: pair.home.name,
      eloRating: 1500, matchesPlayed: 0, goalsFor: 0, goalsAgainst: 0
    };
    const away = ratings.get(pair.away.id) || {
      teamId: pair.away.id, teamName: pair.away.name,
      eloRating: 1500, matchesPlayed: 0, goalsFor: 0, goalsAgainst: 0
    };
    const homeEloBefore = home.eloRating;
    const awayEloBefore = away.eloRating;
    const elo = updateEloRatings({
      homeRating: homeEloBefore, awayRating: awayEloBefore, homeScore, awayScore
    });

    home.teamName = pair.home.name;
    home.eloRating = elo.homeRating;
    home.matchesPlayed += 1;
    home.goalsFor += homeScore;
    home.goalsAgainst += awayScore;
    away.teamName = pair.away.name;
    away.eloRating = elo.awayRating;
    away.matchesPlayed += 1;
    away.goalsFor += awayScore;
    away.goalsAgainst += homeScore;
    ratings.set(home.teamId, home);
    ratings.set(away.teamId, away);
    results.push({
      providerEventId: eventId,
      homeTeamId: home.teamId,
      awayTeamId: away.teamId,
      homeScore, awayScore, homeEloBefore, awayEloBefore
    });
  }

  return {
    ratings: [...ratings.values()].sort((a, b) => a.teamId.localeCompare(b.teamId)),
    results,
    skipped,
    firstScheduledAt: ordered[0]?.scheduled_at || null,
    lastScheduledAt: ordered.at(-1)?.scheduled_at || null
  };
}

const INTERNAL_MODEL_COMPETITION_ID = "sr:competition:17";

export const VERIFIED_RESULTS_SQL = `
  SELECT e.provider_event_id,e.provider_payload,e.scheduled_at,
         r.event_status,r.home_score,r.away_score,r.verified,
         r.provider_payload AS result_payload
  FROM sportsbook_v2_events e
  JOIN sportsbook_v2_event_results r ON r.provider_event_id=e.provider_event_id
  WHERE e.competition_id='sr:competition:17'
    AND r.result_source='sportradar-soccer-v4'
    AND r.verified=TRUE
    AND lower(r.event_status)='closed'
    AND r.home_score IS NOT NULL AND r.away_score IS NOT NULL
    AND COALESCE(r.provider_payload->'soccer_v4'->>'score_period','')='NORMAL_TIME'
    AND COALESCE(r.provider_payload->'soccer_v4'->>'validation_required','false')<>'true'
    AND COALESCE(r.provider_payload->'soccer_v4'->>'decided_by_fed','false')<>'true'
    AND COALESCE(r.provider_payload->'soccer_v4'->>'scout_abandoned','false')<>'true'
  ORDER BY e.scheduled_at ASC,e.provider_event_id ASC
`;

const EPL_FIXTURE_TEAM_IDS_SQL = `
  SELECT DISTINCT competitor->>'id' AS team_id
  FROM sportsbook_v2_events e
  CROSS JOIN LATERAL jsonb_array_elements(
    COALESCE(e.provider_payload->'sport_event'->'competitors','[]'::jsonb)
  ) AS competitor
  WHERE e.competition_id='sr:competition:17'
    AND competitor->>'id' ~ '^sr:competitor:[0-9]+
  const source = await query(VERIFIED_RESULTS_SQL);
  const replay = buildChronologicalEloReplay(source.rows);
  return {
    sourceRows: source.rowCount,
    matchesProcessed: replay.results.length,
    teams: replay.ratings.length,
    skipped: replay.skipped,
    firstScheduledAt: replay.firstScheduledAt,
    lastScheduledAt: replay.lastScheduledAt
  };
}

export async function replayInternalModelRatings() {
  return tx(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gasterus_internal_elo_replay_epl_v1'))");
    const [source, fixtureTeams] = await Promise.all([
      client.query(VERIFIED_RESULTS_SQL),
      client.query(EPL_FIXTURE_TEAM_IDS_SQL)
    ]);
    const replay = buildChronologicalEloReplay(source.rows);
    const history = summarizeEplTeamHistory(
      [...new Set(fixtureTeams.rows.map(row => row.team_id))],
      replay.ratings
    );
    if (!replay.results.length || replay.skipped.length) {
      const error = new Error("INTERNAL_ELO_REPLAY_INPUT_INCOMPLETE");
      error.code = error.message;
      error.sourceRows = source.rowCount;
      error.matchesProcessed = replay.results.length;
      error.skipped = replay.skipped.length;
      throw error;
    }
    if (!history.fixtureTeams || history.teamsBelowMinimum.length > 0) {
      const error = new Error("INTERNAL_EPL_ELO_MINIMUM_HISTORY_UNMET");
      error.code = error.message;
      error.sourceRows = source.rowCount;
      error.matchesProcessed = replay.results.length;
      error.teamsBelowMinimum = history.teamsBelowMinimum.length;
      error.minimumMatchesPlayed = history.minimumMatchesPlayed;
      throw error;
    }

    const fixtureTeams = await client.query(`
      SELECT DISTINCT competitor->>'id' AS team_id
      FROM sportsbook_v2_events e
      CROSS JOIN LATERAL jsonb_array_elements(
        COALESCE(e.provider_payload->'sport_event'->'competitors','[]'::jsonb)
      ) AS competitor
      WHERE e.competition_id=$1
        AND competitor->>'id' ~ '^sr:competitor:[0-9]+
    await client.query(`
      UPDATE sportsbook_internal_markets
      SET status='SUSPENDED',version=version+1,updated_at=now()
      WHERE odds_origin='MODEL' AND status='ACTIVE'
        AND provider_event_id IN (
          SELECT provider_event_id FROM sportsbook_v2_events
          WHERE competition_id=$1
        )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(`
      DELETE FROM sportsbook_internal_model_results
      WHERE provider_event_id IN (
        SELECT provider_event_id FROM sportsbook_v2_events
        WHERE competition_id=$1
      )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(
      "DELETE FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])",
      [teamIds]
    );

    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(
        team_id,team_name,elo_rating,matches_played,goals_for,goals_against,updated_at
      )
      SELECT x.team_id,x.team_name,x.elo_rating,x.matches_played,
             x.goals_for,x.goals_against,now()
      FROM jsonb_to_recordset($1::jsonb) AS x(
        team_id text,team_name text,elo_rating numeric,matches_played integer,
        goals_for integer,goals_against integer
      )
    `, [JSON.stringify(replay.ratings.map(row => ({
      team_id: row.teamId, team_name: row.teamName, elo_rating: row.eloRating,
      matches_played: row.matchesPlayed, goals_for: row.goalsFor,
      goals_against: row.goalsAgainst
    }))) ]);

    await client.query(`
      INSERT INTO sportsbook_internal_model_results(
        provider_event_id,home_team_id,away_team_id,home_score,away_score,
        home_elo_before,away_elo_before
      )
      SELECT x.provider_event_id,x.home_team_id,x.away_team_id,x.home_score,
             x.away_score,x.home_elo_before,x.away_elo_before
      FROM jsonb_to_recordset($1::jsonb) AS x(
        provider_event_id text,home_team_id text,away_team_id text,
        home_score integer,away_score integer,
        home_elo_before numeric,away_elo_before numeric
      )
    `, [JSON.stringify(replay.results.map(row => ({
      provider_event_id: row.providerEventId, home_team_id: row.homeTeamId,
      away_team_id: row.awayTeamId, home_score: row.homeScore,
      away_score: row.awayScore, home_elo_before: row.homeEloBefore,
      away_elo_before: row.awayEloBefore
    }))) ]);

    return {
      competitionId: INTERNAL_MODEL_COMPETITION_ID,
      sourceRows: source.rowCount,
      matchesProcessed: replay.results.length,
      teams: replay.ratings.length,
      firstScheduledAt: replay.firstScheduledAt,
      lastScheduledAt: replay.lastScheduledAt,
      modelMarketsSuspended: true
    };
  }, { isolation: "SERIALIZABLE" });
}

    `, [INTERNAL_MODEL_COMPETITION_ID]);
    const teamIds = [...new Set([
      ...replay.ratings.map(row => row.teamId),
      ...fixtureTeams.rows.map(row => row.team_id)
    ])];
    await client.query(`
      UPDATE sportsbook_internal_markets
      SET status='SUSPENDED',version=version+1,updated_at=now()
      WHERE odds_origin='MODEL' AND status='ACTIVE'
        AND provider_event_id IN (
          SELECT provider_event_id FROM sportsbook_v2_events
          WHERE competition_id=$1
        )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(`
      DELETE FROM sportsbook_internal_model_results
      WHERE provider_event_id IN (
        SELECT provider_event_id FROM sportsbook_v2_events
        WHERE competition_id=$1
      )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(
      "DELETE FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])",
      [teamIds]
    );

    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(
        team_id,team_name,elo_rating,matches_played,goals_for,goals_against,updated_at
      )
      SELECT x.team_id,x.team_name,x.elo_rating,x.matches_played,
             x.goals_for,x.goals_against,now()
      FROM jsonb_to_recordset($1::jsonb) AS x(
        team_id text,team_name text,elo_rating numeric,matches_played integer,
        goals_for integer,goals_against integer
      )
    `, [JSON.stringify(replay.ratings.map(row => ({
      team_id: row.teamId, team_name: row.teamName, elo_rating: row.eloRating,
      matches_played: row.matchesPlayed, goals_for: row.goalsFor,
      goals_against: row.goalsAgainst
    }))) ]);

    await client.query(`
      INSERT INTO sportsbook_internal_model_results(
        provider_event_id,home_team_id,away_team_id,home_score,away_score,
        home_elo_before,away_elo_before
      )
      SELECT x.provider_event_id,x.home_team_id,x.away_team_id,x.home_score,
             x.away_score,x.home_elo_before,x.away_elo_before
      FROM jsonb_to_recordset($1::jsonb) AS x(
        provider_event_id text,home_team_id text,away_team_id text,
        home_score integer,away_score integer,
        home_elo_before numeric,away_elo_before numeric
      )
    `, [JSON.stringify(replay.results.map(row => ({
      provider_event_id: row.providerEventId, home_team_id: row.homeTeamId,
      away_team_id: row.awayTeamId, home_score: row.homeScore,
      away_score: row.awayScore, home_elo_before: row.homeEloBefore,
      away_elo_before: row.awayEloBefore
    }))) ]);

    return {
      competitionId: INTERNAL_MODEL_COMPETITION_ID,
      sourceRows: source.rowCount,
      matchesProcessed: replay.results.length,
      teams: replay.ratings.length,
      firstScheduledAt: replay.firstScheduledAt,
      lastScheduledAt: replay.lastScheduledAt,
      modelMarketsSuspended: true
    };
  }, { isolation: "SERIALIZABLE" });
}

`;

function summarizeEplTeamHistory(fixtureTeamIds, ratings) {
  const byTeam = new Map(ratings.map(row => [row.teamId,row]));
  const teamsBelowMinimum = fixtureTeamIds.filter(teamId =>
    Number(byTeam.get(teamId)?.matchesPlayed || 0) < 3
  );
  const counts = fixtureTeamIds.map(teamId =>
    Number(byTeam.get(teamId)?.matchesPlayed || 0)
  );
  return {
    fixtureTeams:fixtureTeamIds.length,
    minimumMatchesPlayed:counts.length ? Math.min(...counts) : 0,
    teamsBelowMinimum
  };
}

export async function previewInternalModelReplay() {
  const [source, fixtureTeams] = await Promise.all([
    query(VERIFIED_RESULTS_SQL),
    query(EPL_FIXTURE_TEAM_IDS_SQL)
  ]);
  const replay = buildChronologicalEloReplay(source.rows);
  const history = summarizeEplTeamHistory(
    [...new Set(fixtureTeams.rows.map(row => row.team_id))],
    replay.ratings
  );
  return {
    sourceRows: source.rowCount,
    matchesProcessed: replay.results.length,
    teams: replay.ratings.length,
    skipped: replay.skipped,
    ...history,
    firstScheduledAt: replay.firstScheduledAt,
    lastScheduledAt: replay.lastScheduledAt
  };
}

export async function replayInternalModelRatings() {
  return tx(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gasterus_internal_elo_replay_epl_v1'))");
    const source = await client.query(VERIFIED_RESULTS_SQL);
    const replay = buildChronologicalEloReplay(source.rows);
    if (!replay.results.length || replay.skipped.length) {
      const error = new Error("INTERNAL_ELO_REPLAY_INPUT_INCOMPLETE");
      error.code = error.message;
      error.sourceRows = source.rowCount;
      error.matchesProcessed = replay.results.length;
      error.skipped = replay.skipped.length;
      throw error;
    }

    const fixtureTeams = await client.query(`
      SELECT DISTINCT competitor->>'id' AS team_id
      FROM sportsbook_v2_events e
      CROSS JOIN LATERAL jsonb_array_elements(
        COALESCE(e.provider_payload->'sport_event'->'competitors','[]'::jsonb)
      ) AS competitor
      WHERE e.competition_id=$1
        AND competitor->>'id' ~ '^sr:competitor:[0-9]+
    await client.query(`
      UPDATE sportsbook_internal_markets
      SET status='SUSPENDED',version=version+1,updated_at=now()
      WHERE odds_origin='MODEL' AND status='ACTIVE'
        AND provider_event_id IN (
          SELECT provider_event_id FROM sportsbook_v2_events
          WHERE competition_id=$1
        )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(`
      DELETE FROM sportsbook_internal_model_results
      WHERE provider_event_id IN (
        SELECT provider_event_id FROM sportsbook_v2_events
        WHERE competition_id=$1
      )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(
      "DELETE FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])",
      [teamIds]
    );

    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(
        team_id,team_name,elo_rating,matches_played,goals_for,goals_against,updated_at
      )
      SELECT x.team_id,x.team_name,x.elo_rating,x.matches_played,
             x.goals_for,x.goals_against,now()
      FROM jsonb_to_recordset($1::jsonb) AS x(
        team_id text,team_name text,elo_rating numeric,matches_played integer,
        goals_for integer,goals_against integer
      )
    `, [JSON.stringify(replay.ratings.map(row => ({
      team_id: row.teamId, team_name: row.teamName, elo_rating: row.eloRating,
      matches_played: row.matchesPlayed, goals_for: row.goalsFor,
      goals_against: row.goalsAgainst
    }))) ]);

    await client.query(`
      INSERT INTO sportsbook_internal_model_results(
        provider_event_id,home_team_id,away_team_id,home_score,away_score,
        home_elo_before,away_elo_before
      )
      SELECT x.provider_event_id,x.home_team_id,x.away_team_id,x.home_score,
             x.away_score,x.home_elo_before,x.away_elo_before
      FROM jsonb_to_recordset($1::jsonb) AS x(
        provider_event_id text,home_team_id text,away_team_id text,
        home_score integer,away_score integer,
        home_elo_before numeric,away_elo_before numeric
      )
    `, [JSON.stringify(replay.results.map(row => ({
      provider_event_id: row.providerEventId, home_team_id: row.homeTeamId,
      away_team_id: row.awayTeamId, home_score: row.homeScore,
      away_score: row.awayScore, home_elo_before: row.homeEloBefore,
      away_elo_before: row.awayEloBefore
    }))) ]);

    return {
      competitionId: INTERNAL_MODEL_COMPETITION_ID,
      sourceRows: source.rowCount,
      matchesProcessed: replay.results.length,
      teams: replay.ratings.length,
      firstScheduledAt: replay.firstScheduledAt,
      lastScheduledAt: replay.lastScheduledAt,
      modelMarketsSuspended: true
    };
  }, { isolation: "SERIALIZABLE" });
}

    `, [INTERNAL_MODEL_COMPETITION_ID]);
    const teamIds = [...new Set([
      ...replay.ratings.map(row => row.teamId),
      ...fixtureTeams.rows.map(row => row.team_id)
    ])];
    await client.query(`
      UPDATE sportsbook_internal_markets
      SET status='SUSPENDED',version=version+1,updated_at=now()
      WHERE odds_origin='MODEL' AND status='ACTIVE'
        AND provider_event_id IN (
          SELECT provider_event_id FROM sportsbook_v2_events
          WHERE competition_id=$1
        )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(`
      DELETE FROM sportsbook_internal_model_results
      WHERE provider_event_id IN (
        SELECT provider_event_id FROM sportsbook_v2_events
        WHERE competition_id=$1
      )
    `, [INTERNAL_MODEL_COMPETITION_ID]);
    await client.query(
      "DELETE FROM sportsbook_internal_team_ratings WHERE team_id=ANY($1::text[])",
      [teamIds]
    );

    await client.query(`
      INSERT INTO sportsbook_internal_team_ratings(
        team_id,team_name,elo_rating,matches_played,goals_for,goals_against,updated_at
      )
      SELECT x.team_id,x.team_name,x.elo_rating,x.matches_played,
             x.goals_for,x.goals_against,now()
      FROM jsonb_to_recordset($1::jsonb) AS x(
        team_id text,team_name text,elo_rating numeric,matches_played integer,
        goals_for integer,goals_against integer
      )
    `, [JSON.stringify(replay.ratings.map(row => ({
      team_id: row.teamId, team_name: row.teamName, elo_rating: row.eloRating,
      matches_played: row.matchesPlayed, goals_for: row.goalsFor,
      goals_against: row.goalsAgainst
    }))) ]);

    await client.query(`
      INSERT INTO sportsbook_internal_model_results(
        provider_event_id,home_team_id,away_team_id,home_score,away_score,
        home_elo_before,away_elo_before
      )
      SELECT x.provider_event_id,x.home_team_id,x.away_team_id,x.home_score,
             x.away_score,x.home_elo_before,x.away_elo_before
      FROM jsonb_to_recordset($1::jsonb) AS x(
        provider_event_id text,home_team_id text,away_team_id text,
        home_score integer,away_score integer,
        home_elo_before numeric,away_elo_before numeric
      )
    `, [JSON.stringify(replay.results.map(row => ({
      provider_event_id: row.providerEventId, home_team_id: row.homeTeamId,
      away_team_id: row.awayTeamId, home_score: row.homeScore,
      away_score: row.awayScore, home_elo_before: row.homeEloBefore,
      away_elo_before: row.awayEloBefore
    }))) ]);

    return {
      competitionId: INTERNAL_MODEL_COMPETITION_ID,
      sourceRows: source.rowCount,
      matchesProcessed: replay.results.length,
      teams: replay.ratings.length,
      firstScheduledAt: replay.firstScheduledAt,
      lastScheduledAt: replay.lastScheduledAt,
      modelMarketsSuspended: true
    };
  }, { isolation: "SERIALIZABLE" });
}
