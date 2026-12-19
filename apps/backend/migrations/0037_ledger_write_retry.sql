-- Ledger writes sent outside a Settlement Attempt. A transaction that reverted keeps its idempotency key for good, so each
-- try after a refusal goes under a key of its own. A row exists only once a write was refused.
CREATE TABLE ledger_write (
  write_key text PRIMARY KEY, -- the key of the first try; later ones add /retry-<attempt>
  attempt int NOT NULL,
  refusals int NOT NULL, -- counted ones, since the write began or its last incident was resolved
  failure text NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  incident_id uuid REFERENCES incident -- raised at the last allowed refusal
);

-- An RD policy version has a key of its own: a refused version is dropped, and the next change takes its number.
ALTER TABLE rd_policy_version ADD COLUMN ledger_key text;
UPDATE rd_policy_version SET ledger_key = 'rd-policy/' || instance_id || '/' || version;
ALTER TABLE rd_policy_version ALTER COLUMN ledger_key SET DEFAULT 'rd-policy/' || gen_random_uuid(), ALTER COLUMN ledger_key SET NOT NULL;
