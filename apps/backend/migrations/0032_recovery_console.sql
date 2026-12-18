-- The Recovery Console (#106, spec §9.8, ADR-0013): manual recovery of a Settlement Attempt and the incident lifecycle, each
-- an approved Instruction. Neither edits the ledger's records: recovery acts from canonical state, and an incident's history
-- only grows.

-- A recovery a maker asked for and a checker approved; the Recovery Engine then runs it from canonical state. `outcome`
-- stays null while a write it sent is still in flight.
CREATE TABLE manual_recovery (
  instruction_id uuid PRIMARY KEY REFERENCES instruction,
  attempt_id uuid NOT NULL REFERENCES settlement_attempt,
  outcome text CHECK (outcome IN ('settled', 'cancelled', 'awaiting-party', 'escalated')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX manual_recovery_running ON manual_recovery (created_at) WHERE outcome IS NULL;

-- Opened when raised; investigated and resolved only by an approved Instruction, each step recorded in incident_event.
ALTER TABLE incident ADD COLUMN status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'INVESTIGATING', 'RESOLVED'));

-- The same difference stays one incident only until it is resolved: a recurrence after that is a new incident (and, where
-- the scope pauses, a new pause). A resolved incident is never reused.
ALTER TABLE incident DROP CONSTRAINT incident_kind_key_key;
CREATE UNIQUE INDEX incident_unresolved ON incident (kind, key) WHERE status <> 'RESOLVED';

CREATE TABLE incident_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incident,
  status text NOT NULL CHECK (status IN ('INVESTIGATING', 'RESOLVED')),
  note text NOT NULL,
  instruction_id uuid NOT NULL UNIQUE REFERENCES instruction,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX incident_event_incident ON incident_event (incident_id, created_at);
