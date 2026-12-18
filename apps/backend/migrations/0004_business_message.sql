-- Business Message inbox and outbox (#75, spec §7.2, §7.8). The inbox row is the durable messageId record that replay
-- protection relies on (ADR-0019): there is no separate nonce store.
CREATE TABLE inbox_message (
  sender_organization_id text NOT NULL,
  message_id uuid NOT NULL,
  message_type text NOT NULL,
  correlation_id text NOT NULL,
  fingerprint text NOT NULL, -- SHA-256 of what the messageId binds; a different one under the same messageId is refused
  envelope jsonb NOT NULL,
  -- Three separate processing statuses (spec §7.8): 202 Accepted means only the first.
  accepted_at timestamptz NOT NULL DEFAULT now(),
  business_processed_at timestamptz,
  settlement_finalized_at timestamptz,
  PRIMARY KEY (sender_organization_id, message_id),
  CHECK (settlement_finalized_at IS NULL OR business_processed_at IS NOT NULL)
);

CREATE INDEX inbox_message_unprocessed ON inbox_message (accepted_at) WHERE business_processed_at IS NULL;

-- Written in the transaction of the business change that sends it; signed only when sent, so a retry after the timestamp
-- window is re-signed with a fresh timestamp and keeps its messageId, correlationId and payload.
CREATE TABLE outbox_message (
  message_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_type text NOT NULL,
  recipient_organization_id text NOT NULL,
  correlation_id text NOT NULL,
  schema_version integer NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  failed_at timestamptz, -- the recipient refused it; never retried
  last_error text, -- error category only (spec §7.7)
  CHECK (delivered_at IS NULL OR failed_at IS NULL)
);

CREATE INDEX outbox_message_due ON outbox_message (next_attempt_at) WHERE delivered_at IS NULL AND failed_at IS NULL;
