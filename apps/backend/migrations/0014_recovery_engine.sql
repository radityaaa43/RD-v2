-- The Recovery Engine (#88, spec §2.9, §9.2, §9.3): a Settlement Attempt of any flow records its parties, the locks and atom
-- it recovers from canonical state, and the policy values locked when it opened.
ALTER TABLE settlement_attempt
  ADD COLUMN parties text[] NOT NULL DEFAULT '{}', -- the Organizations settling the obligation
  ADD COLUMN locks jsonb NOT NULL DEFAULT '[]', -- [{noto, lockId, owner, amount, cancelCall?}]: owner is a Signing Identity
  ADD COLUMN atom jsonb, -- {address, canceller}: the RestrictedAtom and this Organization's canceller identity
  ADD COLUMN policy jsonb NOT NULL DEFAULT '{}', -- locked when the attempt opens: {dTradeMs, recoveryGracePeriodMs}
  ADD COLUMN escalated_at timestamptz; -- escalated once, with an incident; never proof of failure

-- An obligation may need several attempts but settles at most once (spec §6.1).
CREATE UNIQUE INDEX settlement_attempt_settled_once ON settlement_attempt (operation_type, business_reference) WHERE status = 'SETTLED';
CREATE INDEX settlement_attempt_open ON settlement_attempt (status) WHERE status IN ('PENDING', 'UNKNOWN');
