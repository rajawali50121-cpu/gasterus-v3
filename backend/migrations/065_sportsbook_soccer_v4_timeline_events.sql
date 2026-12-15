BEGIN;

CREATE TABLE IF NOT EXISTS sportsbook_soccer_v4_timeline_events (
  provider_event_id TEXT NOT NULL REFERENCES sportsbook_v2_events(provider_event_id) ON DELETE RESTRICT,
  timeline_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ,
  description TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload JSONB NOT NULL,
  PRIMARY KEY(provider_event_id,timeline_event_id)
);
CREATE INDEX IF NOT EXISTS sportsbook_soccer_v4_timeline_events_event_time_idx
  ON sportsbook_soccer_v4_timeline_events(provider_event_id,occurred_at DESC);

COMMIT;
