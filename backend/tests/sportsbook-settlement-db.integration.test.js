import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  acknowledgeSportsbookResultCorrection,
  ownerVoidRefundPostponedSportsbookTicket,
  settleReadySportsbookTickets
} from "../src/sportsbook-next/settlement-service.js";
import { pool, tx, closeDatabase } from "../src/db.js";
import { persistSoccerResultRevisions } from "../src/sportsbook-next/results-repository.js";
import { createSportsbookTicket, __sportsbookBetting } from "../src/sportsbook-next/betting-service.js";
import { postTransfer, postSystemTransfer, SYSTEM_ACCOUNTS, verifyLedger } from "../src/ledger.js";

const enabled = process.env.SPORTSBOOK_DB_INTEGRATION === "true" &&
  Boolean(process.env.DATABASE_URL || process.env.DATABASE_URL_OVERRIDE);

test("PostgreSQL executes correction review and ticket settlement transactions", { skip: !enabled }, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const memberId = randomUUID();
  const actorId = null;
  const fixtureTickets = [];
  const eventIds = [];
  const marketKeys = [];
  let eventCounter = 0;
  const assertCode = (code) => error => error?.code === code;

  try {
    await pool.query(
      "INSERT INTO users(id,username,password_hash) VALUES($1,$2,$3)",
      [memberId, `sportsbook-db-${suffix}`, "integration-test-only"]
    );
    await pool.query(
      "INSERT INTO ledger_accounts(id,owner_user_id,account_code,account_type,current_balance) VALUES($1,$2,$3,'MEMBER',0)",
      [randomUUID(), memberId, `MEMBER:${suffix}`]
    );
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,'SYSTEM:SPORTSBOOK_HOLD','SYSTEM',0) ON CONFLICT(account_code) DO NOTHING",
      [randomUUID()]
    );
    const hold = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code='SYSTEM:SPORTSBOOK_HOLD'");
    const sourceCode = `SYSTEM:SPORTSBOOK_TEST_SOURCE:${suffix}`;
    await pool.query(
      "INSERT INTO ledger_accounts(id,account_code,account_type,current_balance) VALUES($1,$2,'SYSTEM',0)",
      [randomUUID(), sourceCode]
    );
    const source = await pool.query("SELECT id,current_balance FROM ledger_accounts WHERE account_code=$1", [sourceCode]);
    const holdBefore = Number(hold.rows[0].current_balance);
    const sourceBefore = Number(source.rows[0].current_balance);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance+50000 WHERE id=$1", [hold.rows[0].id]);
    await pool.query("UPDATE ledger_accounts SET current_balance=current_balance-50000 WHERE id=$1", [source.rows[0].id]);
    const seedTransactionId = randomUUID();
    await tx(async client => {
      await client.query(
        "INSERT INTO ledger_transactions(id,transaction_type,reference_type,reference_id,idempotency_key,metadata) VALUES($1,'TEST_SPORTSBOOK_HOLD_SEED','SPORTSBOOK_TEST_SEED',$2,$3,'{}'::jsonb)",
        [seedTransactionId, suffix, `seed:${suffix}`]
      );
      await client.query(
        `INSERT INTO ledger_entries(id,transaction_id,account_id,amount_signed,balance_before,balance_after)
         VALUES($1,$2,$3,-50000,$4,$5),($6,$2,$7,50000,$8,$9)`,
        [randomUUID(), seedTransactionId, source.rows[0].id, sourceBefore, sourceBefore - 50000,
          randomUUID(), hold.rows[0].id, holdBefore, holdBefore + 50000]
      );
    });

    // Exercise the real GASTERUS member ticket service and ledger with a
    // mocked official Odds Comparison response in this disposable PostgreSQL DB.
    await tx(async client => {
      await postTransfer(client, {
        memberId,
        systemCode: sourceCode,
        memberDelta: 10_000,
        type: "TEST_SPORTSBOOK_MEMBER_FUNDING",
        referenceType: "SPORTSBOOK_TEST_FUNDING",
        referenceId: suffix,
        idempotencyKey: `sportsbook-test:${suffix}:member-fund`,
        actorId
      });
      await postSystemTransfer(client, {
        fromCode: sourceCode,
        toCode: SYSTEM_ACCOUNTS.SPORTSBOOK_RISK_RESERVE,
        amount: 30_000,
        type: "TEST_SPORTSBOOK_RISK_RESERVE_FUNDING",
        referenceType: "SPORTSBOOK_TEST_FUNDING",
        referenceId: suffix,
        idempotencyKey: `sportsbook-test:${suffix}:risk-fund`,
        actorId
      });
    });

    // Seed the exact verified FT 1X2 mapping used by the domain resolver tests.
    // This is isolated to the disposable integration database; it does not alter production mappings.
    await pool.query(
      `INSERT INTO sportsbook_v2_market_catalog(
         market_code,sport_id,display_name,settlement_rule,enabled
       ) VALUES('SOCCER_1X2_3WAY','sr:sport:1','Match Winner','SOCCER_1X2_3WAY',TRUE)
       ON CONFLICT(market_code) DO UPDATE SET enabled=TRUE`,
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_provider_market_mappings(
         provider_product,sport_id,provider_market_id,provider_market_name,period_code,
         market_code,mapping_status,enabled,outcomes
       ) VALUES('oddscomparison-prematch-v2','sr:sport:1','sr:market:1','Match Winner','FT',
                'SOCCER_1X2_3WAY','VERIFIED',TRUE,
                '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb)
       ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
       DO UPDATE SET market_code=EXCLUDED.market_code,mapping_status='VERIFIED',enabled=TRUE,
                     outcomes=EXCLUDED.outcomes`,
    );

    await pool.query(
      `INSERT INTO sportsbook_v2_provider_market_mappings(
         provider_product,sport_id,provider_market_id,provider_market_name,period_code,
         market_code,mapping_status,enabled,outcomes,provider_definition,mapping_version
       ) VALUES
         ('oddscomparison-prematch-v2','sr:sport:1','sr:market:60','1st half 1x2','HT',
          'SOCCER_1X2_3WAY','PENDING',FALSE,
          '{"HOME":"HOME","DRAW":"DRAW","AWAY":"AWAY"}'::jsonb,
          '{"specifiers":"","requires_observed_prematch_odds":true}'::jsonb,1),
         ('oddscomparison-prematch-v2','sr:sport:1','sr:market:66','1st half handicap','HT',
          'SOCCER_ASIAN_HANDICAP_2WAY','PENDING',FALSE,
          '{"HOME_HANDICAP":"HOME_HANDICAP","AWAY_HANDICAP":"AWAY_HANDICAP"}'::jsonb,
          '{"specifiers":"","requires_observed_prematch_odds":true}'::jsonb,1),
         ('oddscomparison-prematch-v2','sr:sport:1','sr:market:68','1st half total','HT',
          'SOCCER_TOTALS_2WAY','PENDING',FALSE,
          '{"OVER":"OVER","UNDER":"UNDER"}'::jsonb,
          '{"specifiers":"","requires_observed_prematch_odds":true}'::jsonb,1)
       ON CONFLICT(provider_product,sport_id,provider_market_id,provider_market_name,period_code)
       DO UPDATE SET market_code=EXCLUDED.market_code,mapping_status='PENDING',enabled=FALSE,
                     outcomes=EXCLUDED.outcomes,provider_definition=EXCLUDED.provider_definition,
                     mapping_version=1`,
    );

    const acceptanceEventId = `sr:sport_event:${Date.now()}9001`;
    const acceptanceMarketKey = "sr:market:1|Match Winner";
    const acceptanceScheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    eventIds.push(acceptanceEventId);
    marketKeys.push(acceptanceMarketKey);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Integration Home','Integration Away',now(),$3::jsonb)`,
      [acceptanceEventId, acceptanceScheduledAt, JSON.stringify({ startTimeConfirmed: true })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_markets(
         provider_event_id,provider_market_key,provider_market_id,market_name,
         is_live,is_active,snapshot_at,provider_payload
       ) VALUES($1,$2,'sr:market:1','Match Winner',FALSE,TRUE,now(),$3::jsonb)`,
      [acceptanceEventId, acceptanceMarketKey, JSON.stringify({ specifiers: "", live: false })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES($1,$2,'sr:market:1','sr:book:10','Integration Book','sr:outcome:1|',
                'sr:outcome:1','home','Home','2.100000',NULL,TRUE,now(),now(),'{}'::jsonb)`,
      [acceptanceEventId, acceptanceMarketKey]
    );

    const htAcceptanceEventId = `sr:sport_event:${Date.now()}9002`;
    const htAcceptanceMarketKey = "sr:market:60|1x2_half_time";
    eventIds.push(htAcceptanceEventId);
    marketKeys.push(htAcceptanceMarketKey);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','Integration Home','Integration Away',now(),$3::jsonb)`,
      [htAcceptanceEventId, acceptanceScheduledAt, JSON.stringify({ startTimeConfirmed: true })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_markets(
         provider_event_id,provider_market_key,provider_market_id,market_name,
         is_live,is_active,snapshot_at,provider_payload
       ) VALUES($1,$2,'sr:market:60','1x2_half_time',FALSE,TRUE,now(),$3::jsonb)`,
      [htAcceptanceEventId, htAcceptanceMarketKey, JSON.stringify({ specifiers: "", live: false })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES
         ($1,$2,'sr:market:60','sr:book:10','Integration Book','sr:outcome:60-home|','sr:outcome:60-home','home','Home','2.100000',NULL,TRUE,now(),now(),'{}'::jsonb)`,
      [htAcceptanceEventId, htAcceptanceMarketKey]
    );
    const incompleteActivation = await pool.query(
      "SELECT public.activate_observed_soccer_ht_mappings() AS activated"
    );
    assert.equal(Number(incompleteActivation.rows[0]?.activated), 0);

    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES
         ($1,$2,'sr:market:60','sr:book:10','Integration Book','sr:outcome:60-draw|','sr:outcome:60-draw','draw','Draw','3.200000',NULL,TRUE,now(),now(),'{}'::jsonb),
         ($1,$2,'sr:market:60','sr:book:10','Integration Book','sr:outcome:60-away|','sr:outcome:60-away','away','Away','3.500000',NULL,TRUE,now(),now(),'{}'::jsonb)`,
      [htAcceptanceEventId, htAcceptanceMarketKey]
    );
    const htActivation = await pool.query(
      "SELECT public.activate_observed_soccer_ht_mappings() AS activated"
    );
    assert.equal(Number(htActivation.rows[0]?.activated), 1);
    const verifiedHtMapping = await pool.query(
      `SELECT mapping_status,enabled,provider_definition->>'verification_source' AS verification_source
       FROM sportsbook_v2_provider_market_mappings
       WHERE provider_product='oddscomparison-prematch-v2'
         AND sport_id='sr:sport:1' AND provider_market_id='sr:market:60'
         AND provider_market_name='1x2_half_time' AND period_code='HT'`
    );
    assert.deepEqual(verifiedHtMapping.rows[0], {
      mapping_status: "VERIFIED", enabled: true,
      verification_source: "observed_production_prematch_odds"
    });

    const htHandicapEventId = `sr:sport_event:${Date.now()}9003`;
    const htHandicapMarketKey = "sr:market:66|1st half handicap";
    eventIds.push(htHandicapEventId);
    marketKeys.push(htHandicapMarketKey);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','HT Handicap Home','HT Handicap Away',now(),$3::jsonb)`,
      [htHandicapEventId, acceptanceScheduledAt, JSON.stringify({ startTimeConfirmed: true })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_markets(
         provider_event_id,provider_market_key,provider_market_id,market_name,
         is_live,is_active,snapshot_at,provider_payload
       ) VALUES($1,$2,'sr:market:66','1st half handicap',FALSE,TRUE,now(),$3::jsonb)`,
      [htHandicapEventId, htHandicapMarketKey, JSON.stringify({ specifiers: "", live: false })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES
         ($1,$2,'sr:market:66','sr:book:10','Integration Book','sr:outcome:66-home|-0.25','sr:outcome:66-home','home_handicap','Home -0.25','1.950000','-0.25',TRUE,now(),now(),'{}'::jsonb)`,
      [htHandicapEventId, htHandicapMarketKey]
    );
    const incompleteHandicapActivation = await pool.query(
      "SELECT public.activate_observed_soccer_ht_mappings() AS activated"
    );
    assert.equal(Number(incompleteHandicapActivation.rows[0]?.activated), 0);
    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES
         ($1,$2,'sr:market:66','sr:book:10','Integration Book','sr:outcome:66-away|+0.25','sr:outcome:66-away','away_handicap','Away +0.25','1.950000','+0.25',TRUE,now(),now(),'{}'::jsonb)`,
      [htHandicapEventId, htHandicapMarketKey]
    );
    const handicapActivation = await pool.query(
      "SELECT public.activate_observed_soccer_ht_mappings() AS activated"
    );
    assert.equal(Number(handicapActivation.rows[0]?.activated), 1);

    const htTotalEventId = `sr:sport_event:${Date.now()}9004`;
    const htTotalMarketKey = "sr:market:68|1st half total";
    eventIds.push(htTotalEventId);
    marketKeys.push(htTotalMarketKey);
    await pool.query(
      `INSERT INTO sportsbook_v2_events(
         provider_event_id,sport_id,scheduled_at,event_status,home_name,away_name,
         snapshot_at,provider_payload
       ) VALUES($1,'sr:sport:1',$2,'not_started','HT Total Home','HT Total Away',now(),$3::jsonb)`,
      [htTotalEventId, acceptanceScheduledAt, JSON.stringify({ startTimeConfirmed: true })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_markets(
         provider_event_id,provider_market_key,provider_market_id,market_name,
         is_live,is_active,snapshot_at,provider_payload
       ) VALUES($1,$2,'sr:market:68','1st half total',FALSE,TRUE,now(),$3::jsonb)`,
      [htTotalEventId, htTotalMarketKey, JSON.stringify({ specifiers: "", live: false })]
    );
    await pool.query(
      `INSERT INTO sportsbook_v2_prices(
         provider_event_id,provider_market_key,provider_market_id,provider_book_id,
         provider_book_name,provider_selection_key,provider_outcome_id,outcome_type,
         outcome_name,odds_decimal,line_value,is_active,source_updated_at,received_at,provider_payload
       ) VALUES
         ($1,$2,'sr:market:68','sr:book:10','Integration Book','sr:outcome:68-over|2.5','sr:outcome:68-over','over','Over 2.5','1.900000','2.5',TRUE,now(),now(),'{}'::jsonb),
         ($1,$2,'sr:market:68','sr:book:10','Integration Book','sr:outcome:68-under|2.5','sr:outcome:68-under','under','Under 2.5','1.900000','2.5',TRUE,now(),now(),'{}'::jsonb)`,
      [htTotalEventId, htTotalMarketKey]
    );
    const totalActivation = await pool.query(
      "SELECT public.activate_observed_soccer_ht_mappings() AS activated"
    );
    assert.equal(Number(totalActivation.rows[0]?.activated), 1);

    const htMappingCounts = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM sportsbook_v2_provider_market_mappings
       WHERE provider_product='oddscomparison-prematch-v2'
         AND sport_id='sr:sport:1' AND period_code='HT'
         AND mapping_status='VERIFIED' AND enabled=TRUE
         AND provider_definition->>'verification_source'='observed_production_prematch_odds'`
    );
    assert.equal(htMappingCounts.rows[0].count, 3);

    const quotaRedisValues = new Map([
      [__sportsbookBetting.FEED_STATUS_KEY, JSON.stringify({ complete: true, quotaLimited: false, errorCount: 0 })],
      [__sportsbookBetting.SNAPSHOT_KEY, JSON.stringify({ complete: true })],
      [__sportsbookBetting.SOCCER_STATUS_KEY, JSON.stringify({ complete: true, pagination: { complete: true } })],
      [__sportsbookBetting.SOCCER_HEARTBEAT_KEY, new Date(Date.now() - 10_000).toISOString()],
      [__sportsbookBetting.SETTLEMENT_STATUS_KEY, JSON.stringify({ healthy: true })],
      [__sportsbookBetting.SETTLEMENT_HEARTBEAT_KEY, new Date(Date.now() - 10_000).toISOString()]
    ]);
    const fakeRedis = {
      get: async key => quotaRedisValues.get(key) ?? null,
      eval: async (_script, options) => options.keys.length === 2 ? [0] : [0, 0, 0, 0]
    };
    const acceptanceEnv = {
      SPORTSBOOK_BET_ACCEPTANCE_ENABLED: "true",
      SPORTSBOOK_PROVIDER_REVALIDATION_ENABLED: "true",
      SPORTSBOOK_PROVIDER_REVALIDATION_MAX_CALLS_PER_30_DAYS: "90",
      SPORTSBOOK_PROVIDER_MAX_AGE_SECONDS: "300",
      SPORTSBOOK_SETTLEMENT_ENABLED: "true",
      SPORTSBOOK_SETTLEMENT_POLL_SECONDS: "15",
      SPORTSBOOK_POLL_MINUTES: "180",
      SPORTRADAR_ODDS_ENABLED: "true",
      SPORTRADAR_API_KEY: "integration-test-key",
      SPORTRADAR_ACCESS_LEVEL: "trial",
      SPORTRADAR_QUOTA_BASELINE_CONFIRMED: "true",
      SPORTRADAR_MAX_CALLS_PER_30_DAYS: "800",
      SPORTRADAR_INITIAL_30_DAY_USAGE: "0",
      SPORTRADAR_DAYS_AHEAD: "3",
      SPORTRADAR_SPORT_IDS: "sr:sport:1",
      SPORTRADAR_TARGET_EVENTS: "50",
      SPORTRADAR_MARKET_PAGE_SIZE: "50",
      SPORTRADAR_MAX_CALLS_PER_CYCLE: "4",
      SPORTRADAR_SOCCER_ENABLED: "true",
      SPORTRADAR_SOCCER_ACCESS_LEVEL: "trial",
      SPORTRADAR_SOCCER_QUOTA_BASELINE_CONFIRMED: "true",
      SPORTRADAR_SOCCER_MAX_CALLS_PER_30_DAYS: "800",
      SPORTRADAR_SOCCER_INITIAL_30_DAY_USAGE: "0",
      SPORTRADAR_SOCCER_POLL_MINUTES: "60",
      SPORTRADAR_SOCCER_MAX_LOOKBACK_DAYS: "2",
      SPORTSBOOK_BET_SINGLE_MIN_STAKE_IDR: "10000",
      SPORTSBOOK_BET_SINGLE_MAX_STAKE_IDR: "10000",
      SPORTSBOOK_BET_SINGLE_MAX_PAYOUT_IDR: "21000",
      SPORTSBOOK_BET_PARLAY_MIN_STAKE_IDR: "10000",
      SPORTSBOOK_BET_PARLAY_MAX_STAKE_IDR: "10000",
      SPORTSBOOK_BET_PARLAY_MAX_PAYOUT_IDR: "21000"
    };
    const readiness = await __sportsbookBetting.getSportsbookBetAcceptanceReadiness({ redis: fakeRedis, env: acceptanceEnv });
    assert.equal(readiness.enabled, true, `Sportsbook readiness failed: ${JSON.stringify(readiness)}`);
    assert.equal(readiness.requiredRiskReserveBalance, 11_000,
      "Risk reserve must cover maximum profit after the member stake is separately held.");

    const makeProviderPayload = odds => ({
      generated_at: new Date().toISOString(),
      sport_event: {
        id: acceptanceEventId,
        start_time: acceptanceScheduledAt,
        start_time_confirmed: true,
        status: "not_started",
        competitors: [
          { qualifier: "home", name: "Integration Home" },
          { qualifier: "away", name: "Integration Away" }
        ]
      },
      markets: [{
        id: "sr:market:1", name: "Match Winner", is_live: false, specifiers: "",
        books: [{
          id: "sr:book:10", name: "Integration Book", removed: false,
          outcomes: [{
            id: "sr:outcome:1", type: "home", odds_decimal: odds, removed: false
          }]
        }]
      }]
    });
    let providerCalls = 0;
    const providerClient = {
      getSportEventMarkets: async () => {
        providerCalls += 1;
        return { body: makeProviderPayload("2.10") };
      }
    };
    const memberSession = {
      userId: memberId,
      createdAt: new Date(Date.now() - 10_000).toISOString()
    };
    const acceptanceInput = {
      stake: 10_000,
      idempotencyKey: `sportsbook-acceptance:${suffix}:one`,
      legs: [{
        providerEventId: acceptanceEventId,
        providerMarketKey: acceptanceMarketKey,
        providerBookId: "sr:book:10",
        providerSelectionKey: "sr:outcome:1|",
        expectedOdds: "2.10"
      }]
    };
    const readinessBeforeTicket = await __sportsbookBetting.getSportsbookBetAcceptanceReadiness({ redis: fakeRedis, env: acceptanceEnv });
    assert.equal(readinessBeforeTicket.enabled, true, `Readiness changed before ticket creation: ${JSON.stringify(readinessBeforeTicket)}`);
    let accepted;
    try {
      accepted = await createSportsbookTicket(memberSession, acceptanceInput, {
        redis: fakeRedis, env: acceptanceEnv, ip: "127.0.0.1", providerClient
      });
    } catch (error) {
      assert.fail(`Ticket creation readiness error: ${error.code}; details=${JSON.stringify(error.details || error.readiness || null)}`);
    }
    fixtureTickets.push(accepted.id);
    assert.equal(accepted.duplicate, false);
    assert.equal(accepted.status, "OPEN");
    assert.equal(accepted.stake, 10_000);
    assert.equal(accepted.totalOdds, "2.100000");
    assert.equal(accepted.potentialPayout, 21_000);
    assert.equal(accepted.balanceBefore, 10_000);
    assert.equal(accepted.balanceAfter, 0);
    assert.equal(providerCalls, 1);

    const replayEnv = { ...acceptanceEnv, SPORTSBOOK_BET_ACCEPTANCE_ENABLED: "false" };
    const duplicate = await createSportsbookTicket(memberSession, acceptanceInput, {
      redis: fakeRedis, env: replayEnv, ip: "127.0.0.1", providerClient
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.id, accepted.id);
    assert.equal(providerCalls, 1);

    const beforeChangedOdds = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    const changedOddsClient = {
      getSportEventMarkets: async () => ({ body: makeProviderPayload("2.20") })
    };
    await assert.rejects(
      createSportsbookTicket(memberSession, {
        ...acceptanceInput, idempotencyKey: `sportsbook-acceptance:${suffix}:changed`
      }, { redis: fakeRedis, env: acceptanceEnv, ip: "127.0.0.1", providerClient: changedOddsClient }),
      assertCode("SPORTSBOOK_PRICE_CHANGED")
    );
    const afterChangedOdds = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    assert.equal(Number(afterChangedOdds.rows[0].current_balance), Number(beforeChangedOdds.rows[0].current_balance));
    const acceptanceLedger = await verifyLedger(pool);
    assert.equal(acceptanceLedger.balanced, true, JSON.stringify(acceptanceLedger));

    // Fund a second isolated test ticket and exercise the real HT mapping lookup.
    await tx(async client => {
      await postTransfer(client, {
        memberId, systemCode: sourceCode, memberDelta: 10_000,
        type: "TEST_SPORTSBOOK_MEMBER_FUNDING_HT",
        referenceType: "SPORTSBOOK_TEST_FUNDING", referenceId: suffix,
        idempotencyKey: `sportsbook-test:${suffix}:member-fund-ht`, actorId
      });
    });
    const htProviderPayload = {
      generated_at: new Date().toISOString(),
      sport_event: {
        id: htAcceptanceEventId, start_time: acceptanceScheduledAt,
        start_time_confirmed: true, status: "not_started",
        competitors: [
          { qualifier: "home", name: "Integration Home" },
          { qualifier: "away", name: "Integration Away" }
        ]
      },
      markets: [{
        id: "sr:market:60", name: "1x2_half_time", is_live: false, specifiers: "",
        books: [{
          id: "sr:book:10", name: "Integration Book", removed: false,
          outcomes: [{ id: "sr:outcome:60-home", type: "home", odds_decimal: "2.10", removed: false }]
        }]
      }]
    };
    const htAccepted = await createSportsbookTicket(memberSession, {
      stake: 10_000,
      idempotencyKey: `sportsbook-acceptance:${suffix}:ht`,
      legs: [{
        providerEventId: htAcceptanceEventId,
        providerMarketKey: htAcceptanceMarketKey,
        providerBookId: "sr:book:10",
        providerSelectionKey: "sr:outcome:60-home|",
        expectedOdds: "2.10"
      }]
    }, {
      redis: fakeRedis, env: acceptanceEnv, ip: "127.0.0.1",
      providerClient: { getSportEventMarkets: async () => ({ body: htProviderPayload }) }
    });
    fixtureTickets.push(htAccepted.id);
    assert.equal(htAccepted.status, "OPEN");
    const htStoredLeg = await pool.query(
      "SELECT period_code,market_code,settlement_rule FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1",
      [htAccepted.id]
    );
    assert.deepEqual(htStoredLeg.rows[0], {
      period_code: "HT", market_code: "SOCCER_1X2_3WAY", settlement_rule: "SOCCER_1X2_3WAY"
    });

    async function addEvent(label, { status = "closed", home = 2, away = 1, matchStatus = "ended", marketId = "sr:market:1" } = {}) {
      const eventId = `sr:sport_event:${Date.now()}${++eventCounter}`;
      const marketKey = `market:${suffix}:${label}`;
      eventIds.push(eventId);
      marketKeys.push(marketKey);
      await pool.query(
        "INSERT INTO sportsbook_v2_events(provider_event_id,sport_id,snapshot_at,event_status) VALUES($1,'sr:sport:1',now(),$2)",
        [eventId, status]
      );
      await pool.query(
        "INSERT INTO sportsbook_v2_markets(provider_event_id,provider_market_key,provider_market_id,snapshot_at) VALUES($1,$2,$3,now())",
        [eventId, marketKey, marketId]
      );
      return { eventId, marketKey, status, home, away, matchStatus };
    }

    async function addTicket(label, legs, {
      review = false, reviewReason = "TEST_REVIEW", stake = 1000, potential = 2000, status = "OPEN"
    } = {}) {
      const ticketId = randomUUID();
      fixtureTickets.push(ticketId);
      await pool.query(
        `INSERT INTO sportsbook_v2_tickets(
          id,invoice,member_id,stake,total_odds,potential_payout,status,idempotency_key,
          balance_before,balance_after,review_required,review_reason
        ) VALUES($1,$2,$3,$4,$5,$6,$10,$7,0,0,$8,$9)`,
        [ticketId, `DB-${suffix}-${label}`, memberId, stake, potential / stake,
          potential, `key-${suffix}-${label}`, review, review ? reviewReason : null, status]
      );
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        await pool.query(
          `INSERT INTO sportsbook_v2_ticket_legs(
            id,ticket_id,leg_no,provider_event_id,provider_market_key,provider_market_id,
            provider_book_id,provider_selection_key,accepted_odds,source_updated_at,
            market_code,outcome_code,settlement_rule,line_value,period_code
          ) VALUES($1,$2,$3,$4,$5,$6,'db-test-book',$7,$8,now(),
                   $9,$10,$11,$12,$13)`,
          [randomUUID(), ticketId, i + 1, leg.eventId, leg.marketKey,
            leg.marketId || "sr:market:1", `selection-${label}-${i}`,
            leg.odds || "2.000000", leg.marketCode || "SOCCER_1X2_3WAY",
            leg.outcome || "HOME", leg.settlementRule || leg.marketCode || "SOCCER_1X2_3WAY",
            leg.lineValue ?? null, leg.periodCode || "FT"]
        );
        if (leg.result) {
          await pool.query(
            `INSERT INTO sportsbook_v2_event_results(
              provider_event_id,result_source,event_status,home_score,away_score,
              source_updated_at,received_at,verified,provider_payload
            ) VALUES($1,'sportradar-soccer-v4',$2,$3,$4,now(),now(),TRUE,$5::jsonb)`,
            [leg.eventId, leg.result.status, leg.result.status === "cancelled" ? null : leg.result.home,
              leg.result.status === "cancelled" ? null : leg.result.away,
              JSON.stringify({
                sport_event_status: {
                  status: leg.result.status, match_status: leg.result.matchStatus || null,
                  home_normaltime_score: leg.result.home, away_normaltime_score: leg.result.away,
                  ...(Array.isArray(leg.result.periodScores) ? { period_scores: leg.result.periodScores } : {})
                },
                soccer_v4: {
                  replaced_by: leg.result.replacedBy || null,
                  score_period: "NORMAL_TIME",
                  review_required: leg.result.reviewRequired === true
                }
              })]
          );
        }
      }
      return ticketId;
    }

    // Correction review: successful acknowledgement executes SELECT/UPDATE/INSERT against PostgreSQL.
    const ackEvent = await addEvent("ack");
    const ackTicket = await addTicket("ack", [{
      ...ackEvent, result: { status: "closed", home: 2, away: 1, matchStatus: "ended" }
    }], { review: true, status: "WON" });
    await pool.query("UPDATE sportsbook_v2_tickets SET settled_at=now() WHERE id=$1", [ackTicket]);
    const ack = await acknowledgeSportsbookResultCorrection({
      ticketId: ackTicket, actorId, note: "Verified current provider revision and reconciled ledger for this integration test.",
      financiallyReconciled: true
    });
    assert.equal(ack.id, ackTicket);
    const storedBaseline = await pool.query(
      "SELECT jsonb_array_length(reviewed_result_snapshot)::int AS count,review_required FROM sportsbook_v2_tickets WHERE id=$1",
      [ackTicket]
    );
    assert.equal(storedBaseline.rows[0].count, 1);
    assert.equal(storedBaseline.rows[0].review_required, false);

    const notReviewEvent = await addEvent("not-review");
    const notReviewTicket = await addTicket("not-review", [notReviewEvent], { review: false });
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: notReviewTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_NOT_PENDING")
    );

    const incompleteEvent = await addEvent("incomplete");
    const incompleteTicket = await addTicket("incomplete", [incompleteEvent], { review: true });
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: incompleteTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_RESULT_SNAPSHOT_INCOMPLETE")
    );

    const conflictEvent = await addEvent("conflict");
    await pool.query(
      `INSERT INTO sportsbook_v2_event_results(
        provider_event_id,result_source,event_status,home_score,away_score,
        source_updated_at,received_at,verified,provider_payload
      ) VALUES($1,'sportradar-soccer-v4','closed',2,1,now(),now(),TRUE,'{"sport_event_status":{"match_status":"ended"}}'::jsonb)`,
      [conflictEvent.eventId]
    );
    const conflictTicket = await addTicket("conflict", [conflictEvent], { review: true, status: "WON" });
    await pool.query("UPDATE sportsbook_v2_tickets SET settled_at=now() WHERE id=$1", [conflictTicket]);
    const conflictFunction = `test_suppress_sportsbook_review_update_${suffix}`;
    const conflictTrigger = `test_suppress_sportsbook_review_update_${suffix}`;
    await pool.query(`
      CREATE FUNCTION public.${conflictFunction}() RETURNS trigger
      LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'
    `);
    await pool.query(`
      CREATE TRIGGER ${conflictTrigger}
      BEFORE UPDATE ON sportsbook_v2_tickets
      FOR EACH ROW WHEN (OLD.id = '${conflictTicket}'::uuid)
      EXECUTE FUNCTION public.${conflictFunction}()
    `);
    await assert.rejects(
      acknowledgeSportsbookResultCorrection({
        ticketId: conflictTicket, actorId, note: "A valid note long enough for this database test.",
        financiallyReconciled: true
      }),
      assertCode("SPORTSBOOK_REVIEW_STATE_CONFLICT")
    );
    await pool.query(`DROP TRIGGER ${conflictTrigger} ON sportsbook_v2_tickets`);
    await pool.query(`DROP FUNCTION public.${conflictFunction}()`);

    // Owner manual void/refund: abandoned event, full audit + ledger reconciliation + idempotency.
    const abandoned = await addEvent("manual-abandoned", { status: "abandoned", home: null, away: null, matchStatus: null });
    const manualOtherLeg = await addEvent("manual-parlay-other", { status: "scheduled", home: null, away: null, matchStatus: null });
    const manualTicket = await addTicket("manual-abandoned-parlay", [
      { ...abandoned }, { ...manualOtherLeg, odds: "1.500000" }
    ], { review: false });
    await persistSoccerResultRevisions([{
      eventId: abandoned.eventId,
      source: "sportradar-soccer-v4",
      status: "abandoned",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: abandoned.eventId },
        sport_event_status: { status: "abandoned" }
      }
    }]);
    const queuedManual = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [manualTicket]
    );
    assert.equal(queuedManual.rows[0].review_required, true);
    assert.equal(queuedManual.rows[0].review_reason, "PROVIDER_EVENT_ABANDONED");
    const postponed = await addEvent("manual-postponed", { status: "postponed", home: null, away: null, matchStatus: null });
    const postponedTicket = await addTicket("manual-postponed", [postponed], { review: false });
    await persistSoccerResultRevisions([{
      eventId: postponed.eventId,
      source: "sportradar-soccer-v4",
      status: "postponed",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: `sr:sport_event:${Date.now()}${eventCounter + 1000}`,
      payload: {
        sport_event: {
          id: postponed.eventId,
          replaced_by: { id: `sr:sport_event:${Date.now()}${eventCounter + 1000}` }
        },
        sport_event_status: { status: "postponed" }
      }
    }]);
    const queuedPostponed = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [postponedTicket]
    );
    assert.equal(queuedPostponed.rows[0].review_required, true);
    assert.equal(queuedPostponed.rows[0].review_reason, "PROVIDER_EVENT_POSTPONED_REPLACED");
    const postponedRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: postponedTicket, actorId,
      reason: "Provider postponed and replaced this event; owner verified the replacement schedule evidence.",
      evidenceReference: "sportradar-event-review:manual-postponed",
      confirmFullTicketVoid: true
    });
    assert.equal(postponedRefund.status, "VOID");
    assert.equal(Number(postponedRefund.refundAmount), 1000);

    const postponedNoReplacement = await addEvent("manual-postponed-no-replacement", {
      status: "postponed", home: null, away: null, matchStatus: null
    });
    const postponedNoReplacementTicket = await addTicket(
      "manual-postponed-no-replacement", [postponedNoReplacement], { review: false }
    );
    await persistSoccerResultRevisions([{
      eventId: postponedNoReplacement.eventId,
      source: "sportradar-soccer-v4",
      status: "postponed",
      homeScore: null,
      awayScore: null,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: postponedNoReplacement.eventId },
        sport_event_status: { status: "postponed" }
      }
    }]);
    const queuedPostponedNoReplacement = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [postponedNoReplacementTicket]
    );
    assert.equal(queuedPostponedNoReplacement.rows[0].review_required, true);
    assert.equal(queuedPostponedNoReplacement.rows[0].review_reason, "PROVIDER_EVENT_POSTPONED");
    const postponedNoReplacementRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: postponedNoReplacementTicket, actorId,
      reason: "Provider postponed the match without publishing a replacement event; owner verified official status.",
      evidenceReference: "sportradar-event-review:manual-postponed-no-replacement",
      confirmFullTicketVoid: true
    });
    assert.equal(postponedNoReplacementRefund.status, "VOID");
    assert.equal(Number(postponedNoReplacementRefund.refundAmount), 1000);

    const ambiguousClosed = await addEvent("closed-missing-match-status");
    const ambiguousTicket = await addTicket("closed-missing-match-status", [ambiguousClosed], { review: false });
    await persistSoccerResultRevisions([{
      eventId: ambiguousClosed.eventId,
      source: "sportradar-soccer-v4",
      status: "closed",
      homeScore: 2,
      awayScore: 1,
      providerGeneratedAt: new Date().toISOString(),
      verified: false,
      reviewRequired: true,
      replacedBy: null,
      payload: {
        sport_event: { id: ambiguousClosed.eventId },
        sport_event_status: { status: "closed", home_score: 2, away_score: 1 }
      }
    }]);
    const queuedAmbiguous = await pool.query(
      "SELECT review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [ambiguousTicket]
    );
    assert.equal(queuedAmbiguous.rows[0].review_required, true);
    assert.equal(queuedAmbiguous.rows[0].review_reason, "PROVIDER_RESULT_REQUIRES_MANUAL_REVIEW");
    // Even if a provider projection later flips verified, owner-review tickets stay out of auto settlement.
    await pool.query("UPDATE sportsbook_v2_event_results SET verified=TRUE WHERE provider_event_id=$1", [ambiguousClosed.eventId]);

    const manualBefore = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    const manualRefund = await ownerVoidRefundPostponedSportsbookTicket({
      ticketId: manualTicket, actorId, reason: "Provider marked the event abandoned and owner verified official evidence.",
      evidenceReference: "sportradar-event-review:manual-abandoned",
      confirmFullTicketVoid: true
    });
    assert.equal(manualRefund.status, "VOID");
    const manualLegStates = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1 ORDER BY leg_no",
      [manualTicket]
    );
    assert.deepEqual(manualLegStates.rows.map(row => row.result_status), ["VOID", "VOID"]);
    assert.equal(Number(manualRefund.refundAmount), 1000);
    assert.equal(Number(manualRefund.reserveReleased), 1000);
    const manualAfter = await pool.query(
      "SELECT current_balance FROM ledger_accounts WHERE owner_user_id=$1",
      [memberId]
    );
    assert.equal(Number(manualAfter.rows[0].current_balance) - Number(manualBefore.rows[0].current_balance), 1000);
    const manualLedger = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND reference_id=$1",
      [manualTicket]
    );
    assert.equal(manualLedger.rows[0].count, 2);
    const manualAudit = await pool.query(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE target_type='SPORTSBOOK_TICKET' AND target_id=$1 AND action='SPORTSBOOK_TICKET_MANUALLY_VOIDED_REFUNDED'",
      [manualTicket]
    );
    assert.equal(manualAudit.rows[0].count, 1);
    await assert.rejects(
      ownerVoidRefundPostponedSportsbookTicket({
        ticketId: manualTicket, actorId, reason: "Repeat request should not issue another refund transaction.",
        evidenceReference: "sportradar-event-review:manual-abandoned",
        confirmFullTicketVoid: true
      }),
      assertCode("SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED")
    );
    const manualLedgerAfterDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_MANUAL_VOID_REFUND' AND reference_id=$1",
      [manualTicket]
    );
    assert.equal(manualLedgerAfterDuplicate.rows[0].count, 2);

    const historicalEvent = await addEvent("manual-historical", { status: "abandoned", home: null, away: null, matchStatus: null });
    const historicalTicket = await addTicket("manual-historical", [{
      ...historicalEvent,
      result: { status: "abandoned", home: null, away: null, reviewRequired: true }
    }], { review: true, reviewReason: "PROVIDER_EVENT_ABANDONED", status: "WON" });
    await assert.rejects(
      ownerVoidRefundPostponedSportsbookTicket({
        ticketId: historicalTicket, actorId, reason: "Historical settled ticket must never be reversed by this path.",
        evidenceReference: "sportradar-event-review:historical",
        confirmFullTicketVoid: true
      }),
      assertCode("SPORTSBOOK_MANUAL_VOID_HISTORICAL_TICKET_BLOCKED")
    );

    // Settlement: real PostgreSQL rows, locks, ledger postings and idempotency.
    const win = await addEvent("win");
    const loss = await addEvent("loss", { home: 0, away: 2 });
    const cancelled = await addEvent("void", { status: "cancelled", home: null, away: null, matchStatus: null });
    const parlayWin = await addEvent("parlay-win");
    const parlayVoid = await addEvent("parlay-void", { status: "cancelled", home: null, away: null, matchStatus: null });

    const winTicket = await addTicket("win", [{ ...win, odds: "2.000000", result: win }]);
    const lossTicket = await addTicket("loss", [{ ...loss, odds: "2.000000", result: loss }]);
    const voidTicket = await addTicket("void", [{
      ...cancelled, odds: "2.000000", result: { ...cancelled, status: "cancelled" }
    }]);
    const parlayTicket = await addTicket("parlay", [
      { ...parlayWin, odds: "2.000000", result: parlayWin },
      { ...parlayVoid, odds: "1.500000", result: { ...parlayVoid, status: "cancelled" } }
    ], { potential: 3000 });

    const first = await settleReadySportsbookTickets({ limit: 50, actorId });
    assert.equal(first.settled, 4);
    assert.equal(first.won, 2);
    assert.equal(first.lost, 1);
    assert.equal(first.void, 1);

    const states = await pool.query(
      "SELECT id,status FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[]) ORDER BY invoice",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    assert.deepEqual(new Set(states.rows.map(row => row.status)), new Set(["WON", "LOST", "VOID"]));
    const parlayLegs = await pool.query(
      "SELECT result_status FROM sportsbook_v2_ticket_legs WHERE ticket_id=$1 ORDER BY leg_no",
      [parlayTicket]
    );
    assert.deepEqual(parlayLegs.rows.map(row => row.result_status), ["WON", "VOID"]);

    const beforeDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    // Quarter-line outcomes must settle through real PostgreSQL ledger transactions.
    const ahHalfLostEvent = await addEvent("ah-half-lost", { home: 1, away: 1, marketId: "sr:market:16" });
    const ahHalfWonEvent = await addEvent("ah-half-won", { home: 1, away: 1, marketId: "sr:market:16" });
    const totalsHalfWonEvent = await addEvent("totals-half-won", { home: 1, away: 1, marketId: "sr:market:18" });
    const halftimeWinEvent = await addEvent("ht-win", { home: 1, away: 2, marketId: "sr:market:60" });
    const ahHalfLostTicket = await addTicket("ah-half-lost", [{
      ...ahHalfLostEvent, marketId: "sr:market:16", marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY", outcome: "HOME_HANDICAP",
      lineValue: "-0.25", odds: "2.000000", result: ahHalfLostEvent
    }], { stake: 1000, potential: 2000 });
    const ahHalfWonTicket = await addTicket("ah-half-won", [{
      ...ahHalfWonEvent, marketId: "sr:market:16", marketCode: "SOCCER_ASIAN_HANDICAP_2WAY",
      settlementRule: "SOCCER_ASIAN_HANDICAP_2WAY", outcome: "AWAY_HANDICAP",
      lineValue: "0.25", odds: "2.000000", result: ahHalfWonEvent
    }], { stake: 1000, potential: 2000 });
    const totalsHalfWonTicket = await addTicket("totals-half-won", [{
      ...totalsHalfWonEvent, marketId: "sr:market:18", marketCode: "SOCCER_TOTALS_2WAY",
      settlementRule: "SOCCER_TOTALS_2WAY", outcome: "UNDER",
      lineValue: "2.25", odds: "2.000000", result: totalsHalfWonEvent
    }], { stake: 1000, potential: 2000 });
    const halftimeWinTicket = await addTicket("ht-win", [{
      ...halftimeWinEvent, marketId: "sr:market:60", periodCode: "HT",
      outcome: "HOME", odds: "2.000000",
      result: {
        ...halftimeWinEvent,
        periodScores: [
          { type: "regular_period", number: 1, home_score: 1, away_score: 0 },
          { type: "regular_period", number: 2, home_score: 0, away_score: 2 }
        ]
      }
    }], { stake: 1000, potential: 2000 });
    const unmappedEvent = await addEvent("unmapped-market", {
      home: 2, away: 1, marketId: "sr:market:999"
    });
    const unmappedTicket = await addTicket("unmapped-market", [{
      ...unmappedEvent, marketId: "sr:market:999", marketCode: "UNSUPPORTED_MARKET",
      settlementRule: "UNSUPPORTED_MARKET", outcome: "HOME",
      odds: "2.000000", result: unmappedEvent
    }], { stake: 1000, potential: 2000 });

    const halfSummary = await settleReadySportsbookTickets({ limit: 50, actorId });
    assert.equal(halfSummary.settled, 4, JSON.stringify(halfSummary));
    assert.equal(halfSummary.manualReview, 1, JSON.stringify(halfSummary));
    assert.equal(halfSummary.lost, 1);
    assert.equal(halfSummary.won, 3);
    const halfStates = await pool.query(
      "SELECT id,status FROM sportsbook_v2_tickets WHERE id=ANY($1::uuid[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const halfStatusById = new Map(halfStates.rows.map(row => [row.id, row.status]));
    assert.equal(halfStatusById.get(ahHalfLostTicket), "LOST");
    assert.equal(halfStatusById.get(ahHalfWonTicket), "WON");
    assert.equal(halfStatusById.get(totalsHalfWonTicket), "WON");
    assert.equal(halfStatusById.get(halftimeWinTicket), "WON");
    const unmappedState = await pool.query(
      "SELECT status,review_required,review_reason FROM sportsbook_v2_tickets WHERE id=$1",
      [unmappedTicket]
    );
    assert.equal(unmappedState.rows[0].status, "OPEN");
    assert.equal(unmappedState.rows[0].review_required, true);
    assert.equal(unmappedState.rows[0].review_reason, "SETTLEMENT_MAPPING_UNSUPPORTED");
    const halfLegs = await pool.query(
      "SELECT ticket_id,result_status,result_payload->>'lineValue' AS line_value,result_payload->>'periodCode' AS period_code,result_payload->>'settlementHomeScore' AS settlement_home_score FROM sportsbook_v2_ticket_legs WHERE ticket_id=ANY($1::uuid[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const halfLegStatus = new Map(halfLegs.rows.map(row => [row.ticket_id, row]));
    assert.equal(halfLegStatus.get(ahHalfLostTicket).result_status, "HALF_LOST");
    assert.equal(halfLegStatus.get(ahHalfLostTicket).line_value, "-0.25");
    assert.equal(halfLegStatus.get(ahHalfWonTicket).result_status, "HALF_WON");
    assert.equal(halfLegStatus.get(ahHalfWonTicket).line_value, "0.25");
    assert.equal(halfLegStatus.get(totalsHalfWonTicket).result_status, "HALF_WON");
    assert.equal(halfLegStatus.get(totalsHalfWonTicket).line_value, "2.25");
    assert.equal(halfLegStatus.get(halftimeWinTicket).result_status, "WON");
    assert.equal(halfLegStatus.get(halftimeWinTicket).period_code, "HT");
    assert.equal(halfLegStatus.get(halftimeWinTicket).settlement_home_score, "1");
    const halfPayouts = await pool.query(
      "SELECT t.id,COALESCE(SUM(e.amount_signed) FILTER (WHERE a.owner_user_id=$2),0)::bigint AS member_delta FROM sportsbook_v2_tickets t JOIN ledger_transactions lt ON lt.id=t.settlement_ledger_transaction_id JOIN ledger_entries e ON e.transaction_id=lt.id JOIN ledger_accounts a ON a.id=e.account_id WHERE t.id=ANY($1::uuid[]) GROUP BY t.id",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket], memberId]
    );
    const actualPrimaryDeltas = new Map(halfPayouts.rows.map(row => [row.id, Number(row.member_delta)]));
    assert.equal(actualPrimaryDeltas.get(ahHalfLostTicket), 500);
    assert.equal(actualPrimaryDeltas.get(ahHalfWonTicket), 1500);
    assert.equal(actualPrimaryDeltas.get(totalsHalfWonTicket), 1500);
    assert.equal(actualPrimaryDeltas.get(halftimeWinTicket), 2000);
    const ledgerCheck = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    // HALF_LOST creates member-return + clearing-loss + reserve-release;
    // each HALF_WON creates member-return + reserve-release; full HT win pays once.
    assert.equal(ledgerCheck.rows[0].count, 8);
    const perTicketLedger = await pool.query(
      "SELECT reference_id,COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[]) GROUP BY reference_id",
      [[ahHalfLostTicket, ahHalfWonTicket, totalsHalfWonTicket, halftimeWinTicket]]
    );
    const perTicketCounts = new Map(perTicketLedger.rows.map(row => [row.reference_id, Number(row.count)]));
    assert.equal(perTicketCounts.get(ahHalfLostTicket), 3);
    assert.equal(perTicketCounts.get(ahHalfWonTicket), 2);
    assert.equal(perTicketCounts.get(totalsHalfWonTicket), 2);
    assert.equal(perTicketCounts.get(halftimeWinTicket), 1);
    const second = await settleReadySportsbookTickets({ limit: 50, actorId });
    const afterDuplicate = await pool.query(
      "SELECT COUNT(*)::int AS count FROM ledger_transactions WHERE reference_type='SPORTSBOOK_TICKET_SETTLEMENT' AND reference_id=ANY($1::text[])",
      [[winTicket, lossTicket, voidTicket, parlayTicket]]
    );
    assert.equal(second.settled, 0);
    assert.equal(afterDuplicate.rows[0].count, beforeDuplicate.rows[0].count);
  } finally {
    // The CI database is disposable. Keep its append-only audit and ledger evidence intact.
    await closeDatabase();
  }
});
