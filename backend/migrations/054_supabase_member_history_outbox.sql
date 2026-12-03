BEGIN;

CREATE TABLE IF NOT EXISTS supabase_member_history_outbox (
  id BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN (
    'SPORTSBOOK_TICKET','SPORTSBOOK_SETTLEMENT_REVISION','LEDGER_TRANSACTION',
    'WALLET_REQUEST','LEGACY_BET_ORDER'
  )),
  entity_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','PROCESSING','COMPLETED','DEAD')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(entity_type, entity_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS supabase_member_history_outbox_pending_idx
  ON supabase_member_history_outbox(status, available_at, created_at)
  WHERE status IN ('PENDING','PROCESSING');
CREATE INDEX IF NOT EXISTS supabase_member_history_outbox_entity_idx
  ON supabase_member_history_outbox(entity_type, entity_id, created_at DESC);

CREATE OR REPLACE FUNCTION enqueue_supabase_member_history()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_entity_type TEXT;
  v_entity_id TEXT;
  v_source_event_id TEXT;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'sportsbook_v2_tickets' THEN
      v_entity_type := 'SPORTSBOOK_TICKET';
      v_entity_id := NEW.id::text;
      v_source_event_id := txid_current()::text;
    WHEN 'sportsbook_v2_settlement_revisions' THEN
      v_entity_type := 'SPORTSBOOK_SETTLEMENT_REVISION';
      v_entity_id := NEW.ticket_id::text;
      v_source_event_id := NEW.id::text;
    WHEN 'wallet_requests' THEN
      v_entity_type := 'WALLET_REQUEST';
      v_entity_id := NEW.id::text;
      v_source_event_id := txid_current()::text;
    WHEN 'money_transaction_events' THEN
      v_entity_type := 'WALLET_REQUEST';
      v_entity_id := NEW.wallet_request_id::text;
      v_source_event_id := NEW.id::text;
    WHEN 'bet_orders' THEN
      v_entity_type := 'LEGACY_BET_ORDER';
      v_entity_id := NEW.id::text;
      v_source_event_id := txid_current()::text;
    ELSE
      RAISE EXCEPTION 'Unsupported outbox source table: %', TG_TABLE_NAME;
  END CASE;

  INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
  VALUES (v_entity_type, v_entity_id, v_source_event_id)
  ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION enqueue_supabase_member_ledger_transaction()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- This is a deferred constraint trigger: ledger entries inserted later in the
  -- same money transaction are visible before the outbox item is emitted.
  IF EXISTS (
    SELECT 1
    FROM ledger_entries e
    JOIN ledger_accounts a ON a.id=e.account_id
    WHERE e.transaction_id=NEW.id
      AND a.account_type='MEMBER'
      AND a.owner_user_id IS NOT NULL
  ) THEN
    INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
    VALUES ('LEDGER_TRANSACTION', NEW.id::text, NEW.id::text)
    ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS supabase_member_history_sportsbook_ticket ON sportsbook_v2_tickets;
CREATE TRIGGER supabase_member_history_sportsbook_ticket
AFTER INSERT OR UPDATE ON sportsbook_v2_tickets
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_history();

DROP TRIGGER IF EXISTS supabase_member_history_settlement_revision ON sportsbook_v2_settlement_revisions;
CREATE TRIGGER supabase_member_history_settlement_revision
AFTER INSERT ON sportsbook_v2_settlement_revisions
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_history();

DROP TRIGGER IF EXISTS supabase_member_history_ledger_transaction ON ledger_transactions;
CREATE CONSTRAINT TRIGGER supabase_member_history_ledger_transaction
AFTER INSERT ON ledger_transactions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_ledger_transaction();

DROP TRIGGER IF EXISTS supabase_member_history_wallet_request ON wallet_requests;
CREATE TRIGGER supabase_member_history_wallet_request
AFTER INSERT OR UPDATE ON wallet_requests
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_history();

DROP TRIGGER IF EXISTS supabase_member_history_money_event ON money_transaction_events;
CREATE TRIGGER supabase_member_history_money_event
AFTER INSERT ON money_transaction_events
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_history();

DROP TRIGGER IF EXISTS supabase_member_history_legacy_bet_order ON bet_orders;
CREATE TRIGGER supabase_member_history_legacy_bet_order
AFTER INSERT OR UPDATE ON bet_orders
FOR EACH ROW EXECUTE FUNCTION enqueue_supabase_member_history();

-- Initial projection backfill: queue source identities only; the worker performs
-- all reads and idempotent upserts after this transaction has committed.
INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
SELECT 'SPORTSBOOK_TICKET', id::text, id::text
FROM sportsbook_v2_tickets
ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;

INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
SELECT 'LEDGER_TRANSACTION', t.id::text, t.id::text
FROM ledger_transactions t
WHERE EXISTS (
  SELECT 1 FROM ledger_entries e
  JOIN ledger_accounts a ON a.id=e.account_id
  WHERE e.transaction_id=t.id
    AND a.account_type='MEMBER'
    AND a.owner_user_id IS NOT NULL
)
ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;

INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
SELECT 'WALLET_REQUEST', id::text, id::text
FROM wallet_requests
ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;

INSERT INTO supabase_member_history_outbox(entity_type, entity_id, source_event_id)
SELECT 'LEGACY_BET_ORDER', id::text, id::text
FROM bet_orders
WHERE wallet_mode='CASH'
ON CONFLICT (entity_type, entity_id, source_event_id) DO NOTHING;

COMMIT;
