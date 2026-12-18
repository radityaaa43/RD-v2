-- Primary Award recovery (#94, spec §5.6, AC-07.3): while CANCELLING, the terminal status the Award ends in once every lock
-- of it is released on the ledger: FAILED when this side never settled anything and was refused, else CANCELLED.
ALTER TABLE primary_award ADD COLUMN ending text CHECK (ending IN ('CANCELLED', 'FAILED'));

-- The inventory burn of a Tranche (spec §5.6): once every Award of it is terminal and its locks are recovered, a BI Operator
-- proposes burning what bi.custodian still holds, M − N_s, and a different BI Approver approves; bi.custodian then burns
-- it once, under the Tranche Reference.
CREATE TABLE inventory_burn (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tranche_id uuid NOT NULL REFERENCES tranche,
  amount numeric(30, 0) NOT NULL CHECK (amount > 0), -- N_b, rupiah: minted for distribution minus settled
  settled numeric(30, 0) NOT NULL CHECK (settled >= 0), -- N_s, rupiah, when proposed
  status text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  burned jsonb, -- the canonical evidence: the burn's Noto Transfer in a confirmed block (transaction hash, block)
  failure text, -- why the burn waits; cleared once burned
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- One live burn per Tranche; a rejected one may be proposed again.
CREATE UNIQUE INDEX inventory_burn_one_live ON inventory_burn (tranche_id) WHERE status <> 'REJECTED';

-- Reconciliation also checks each distributed Tranche: M = N_s + N_b + what bi.custodian still holds.
ALTER TABLE reconciliation_finding DROP CONSTRAINT reconciliation_finding_scope_check;
ALTER TABLE reconciliation_finding ADD CONSTRAINT reconciliation_finding_scope_check CHECK (scope IN ('RD_SUPPLY', 'RD_MIRROR', 'DFABI_DISTRIBUTION'));
