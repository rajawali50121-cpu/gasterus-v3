ALTER TABLE casino_callback_events
  ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT 'SUCCESS'
    CHECK (outcome IN ('SUCCESS', 'REJECTED')),
  ADD COLUMN IF NOT EXISTS result_message TEXT NOT NULL DEFAULT 'Callback processed successfully.';
