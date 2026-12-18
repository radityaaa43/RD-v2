-- RD supply reconciliation and the conversion pause in BI's backend (#81, spec §5.4, §9.5, ADR-0007, ADR-0013).

-- An incident raised by an unexplained mismatch. The same unexplained difference stays one incident, however many runs
-- find it; resolving an incident is a manual process (spec §12).
CREATE TABLE incident (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  key text NOT NULL, -- what makes the difference the same one: scope and amount per mismatch
  detail jsonb NOT NULL,
  raised_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, key)
);

-- One evaluation of T = S + I_p + R_p and of the hook mirror against canonical Noto, at one Besu checkpoint.
CREATE TABLE reconciliation_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('RESTART', 'INTERVAL')),
  checkpoint_block bigint, -- the Besu block this Organization's node had confirmed when the run read the ledger
  t numeric(78, 0), -- Mock RTGS RD technical account balance
  s numeric(78, 0), -- canonical Noto RD total supply, including locked
  i_p numeric(78, 0), -- final Giro debits whose mint is not final and not compensated
  r_p numeric(78, 0), -- final burns whose Giro credit is not complete
  failure text, -- why canonical evidence could not be read; the run then holds one UNKNOWN finding
  started_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX reconciliation_run_page ON reconciliation_run (started_at, id);

CREATE TABLE reconciliation_finding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES reconciliation_run,
  organization_id text NOT NULL, -- the Organization the finding concerns: the requesting bank of a conversion, or BI
  scope text NOT NULL CHECK (scope IN ('RD_SUPPLY', 'RD_MIRROR')),
  subject text, -- the Conversion Reference that explains the finding, if one does
  class text NOT NULL CHECK (class IN ('EXPECTED', 'OVERDUE', 'UNKNOWN', 'MISMATCH')),
  detail jsonb NOT NULL,
  incident_id uuid REFERENCES incident,
  CHECK ((class = 'MISMATCH') = (incident_id IS NOT NULL))
);

CREATE INDEX reconciliation_finding_run ON reconciliation_finding (run_id);

-- The conversion pause, one row per change, never updated except to record the hook transaction that applied it. The
-- latest row is in force; it is set on a mismatch or by a BI Policy Administrator and lifted only by an approved
-- Instruction.
CREATE TABLE conversion_pause (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  paused boolean NOT NULL,
  reason text NOT NULL,
  incident_id uuid REFERENCES incident, -- set automatically on this incident
  actor_id uuid REFERENCES app_user, -- set by this BI Policy Administrator
  instruction_id uuid REFERENCES instruction, -- lifted by this approved Instruction
  ledger jsonb, -- the hook transaction that applied it: transaction hash and block
  failure text, -- why applying it to the hook failed last; it is retried
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(incident_id, actor_id, instruction_id) = 1),
  CHECK (paused = (instruction_id IS NULL))
);

CREATE INDEX conversion_pause_latest ON conversion_pause (created_at DESC);
