-- Full reconciliation and mirror correction (#105, spec §9.5, §9.7, AC-14.1, AC-14.3).

-- A run also starts before every Checkpoint (a Record Date snapshot) and after every mirror correction.
ALTER TABLE reconciliation_run DROP CONSTRAINT reconciliation_run_trigger_check;
ALTER TABLE reconciliation_run ADD CONSTRAINT reconciliation_run_trigger_check CHECK (trigger IN ('RESTART', 'INTERVAL', 'CHECKPOINT', 'CORRECTION'));

-- Every Asset Instance's mirror, each Series' supply, payment authorizations and Settlement Attempts' locks and atoms.
ALTER TABLE reconciliation_finding DROP CONSTRAINT reconciliation_finding_scope_check;
ALTER TABLE reconciliation_finding ADD CONSTRAINT reconciliation_finding_scope_check CHECK (scope IN (
  'RD_SUPPLY', 'RD_MIRROR', 'DFABI_DISTRIBUTION', 'DFABI_MIRROR', 'DFABI_SERIES', 'PAYMENT_AUTHORIZATION', 'SETTLEMENT_ATTEMPT'
));

-- A Series' hook pause, set on an unexplained mismatch of its mirror and lifted only by an approved Instruction: one row per
-- change, as conversion_pause. The latest row of a Series is in force.
CREATE TABLE dfabi_pause (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  series_code text NOT NULL,
  paused boolean NOT NULL,
  reason text NOT NULL,
  incident_id uuid REFERENCES incident,
  instruction_id uuid REFERENCES instruction,
  ledger jsonb, -- the hook transaction that applied it
  failure text, -- why applying it failed last; it is retried
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(incident_id, instruction_id) = 1),
  CHECK (paused = (instruction_id IS NULL))
);

CREATE INDEX dfabi_pause_latest ON dfabi_pause (series_code, created_at DESC);

-- A mirror correction (spec §9.7): the exact correction a BI Operator asked for and a BI Approver approved, applied once by
-- the recovery identity under the Instruction's key; reconciliation reruns after it.
CREATE TABLE mirror_correction (
  instruction_id uuid PRIMARY KEY REFERENCES instruction,
  series_code text NOT NULL,
  correction jsonb NOT NULL, -- { settledLocks: [lockId], adjustments: [{ wallet, amount }] }
  status text NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'FAILED')),
  failure text,
  ledger jsonb, -- the hook transaction and the events it emitted, each with its emitting contract
  rerun_id uuid REFERENCES reconciliation_run, -- the reconciliation run after it
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
