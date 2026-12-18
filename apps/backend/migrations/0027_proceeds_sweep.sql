-- Primary Award proceeds sweep (#95, spec §5.11, AC-12.2): per Tranche, once its distribution is terminal and its unsold
-- inventory burned, a BI Operator proposes moving the RD the settled Awards paid into bi.rd.treasury to the issuer, and a
-- different BI Approver approves. bi.rd.conversion.registrar then authorizes one ISSUANCE_PROCEEDS_SWEEP payment in the RD
-- hook, keyed by the commitment of the sweep's Conversion Reference; bi.rd.treasury burns it, final first; Mock RTGS credits
-- the issuer's account second, retried until it succeeds (CREDIT_PENDING), never answered by a re-mint.
CREATE TABLE proceeds_sweep (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tranche_id uuid NOT NULL REFERENCES tranche,
  reference text NOT NULL UNIQUE, -- the Conversion Reference: one per sweep, reused by every retry
  salt text NOT NULL, -- the ConversionReference commitment's salt and hash, kept private; the hash is the hook's key
  commitment text NOT NULL,
  wallet text NOT NULL, -- bi.rd.treasury's address
  amount numeric(78, 0) NOT NULL CHECK (amount > 0 AND amount % 100 = 0), -- raw RD units: what the settled Awards paid
  issuer_account text NOT NULL CHECK (issuer_account IN ('bi.monetary-operations', 'government.rkun')),
  status text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'REJECTED', 'APPROVED', 'CREDIT_PENDING', 'SWEPT')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  authorization_receipt jsonb, -- the hook's authorizePayment transaction (hash, block)
  burned jsonb, -- the canonical evidence: the burn's Noto Transfer in a confirmed block (hash, block)
  credit jsonb, -- the verified Mock RTGS credit confirmation
  failure text, -- why the sweep waits; cleared on progress
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- One live sweep per Tranche; a rejected one may be proposed again.
CREATE UNIQUE INDEX proceeds_sweep_one_live ON proceeds_sweep (tranche_id) WHERE status <> 'REJECTED';
