-- Fail-closed around a BI outage in BI's backend (#104, spec §9.6, ADR-0013): the startup barrier's states as it walks them
-- after BI's node returns, and every lease renewal on the lease guard.

CREATE TABLE startup_barrier_transition (
  id bigserial PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('RECONCILIATION_PENDING', 'EVENT_CATCH_UP', 'STATE_RECONCILIATION', 'READY')),
  detail jsonb NOT NULL DEFAULT '{}', -- why it entered the state: the node problem, the unapplied unlocks, the differing mirrors
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lease_renewal (
  id bigserial PRIMARY KEY,
  valid_until timestamptz NOT NULL, -- the lease's Besu end time after this renewal
  transaction_hash text NOT NULL,
  renewed_at timestamptz NOT NULL DEFAULT now()
);
