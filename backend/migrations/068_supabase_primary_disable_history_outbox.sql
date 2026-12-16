DO $$
BEGIN
  IF current_setting('app.gasterus_database_provider', true) = 'supabase' THEN
    -- Supabase is the primary operational database in this deployment.
    -- Member history is queried directly from core tables, so the legacy
    -- Railway-to-Supabase projection outbox must not enqueue duplicate rows.
    DROP TRIGGER IF EXISTS supabase_member_history_sportsbook_ticket ON sportsbook_v2_tickets;
    DROP TRIGGER IF EXISTS supabase_member_history_settlement_revision ON sportsbook_v2_settlement_revisions;
    DROP TRIGGER IF EXISTS supabase_member_history_ledger_transaction ON ledger_transactions;
    DROP TRIGGER IF EXISTS supabase_member_history_wallet_request ON wallet_requests;
    DROP TRIGGER IF EXISTS supabase_member_history_money_event ON money_transaction_events;
    DROP TRIGGER IF EXISTS supabase_member_history_legacy_bet_order ON bet_orders;
  END IF;
END
$$;
