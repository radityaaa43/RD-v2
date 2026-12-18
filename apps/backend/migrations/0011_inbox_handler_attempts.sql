-- A failing inbox handler is retried a limited number of times, then raises an incident and stops (#75, spec §7.4).
ALTER TABLE inbox_message
  ADD COLUMN handler_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN handler_exhausted_at timestamptz;

DROP INDEX inbox_message_unprocessed;
CREATE INDEX inbox_message_unprocessed ON inbox_message (accepted_at) WHERE business_processed_at IS NULL AND handler_exhausted_at IS NULL;
