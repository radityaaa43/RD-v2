-- Mint authorization of a Tranche (spec §4.3, §5.6; decisions of 2026-12-18): once every Auction of the Tranche has approved
-- Awards, a BI Operator proposes the awarded total and a different BI Approver approves it; `bi.policy.admin` then fixes it
-- on the Series' hook, which refuses a second authorization.
CREATE TABLE mint_authorization (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tranche_id uuid NOT NULL REFERENCES tranche,
  amount numeric(30, 0) NOT NULL CHECK (amount > 0), -- Nominal in rupiah: the total of the Tranche's approved Awards
  status text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  approval jsonb, -- the hook's authorizeMint transaction id, hash and block
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- One live mint authorization per Tranche; a rejected one may be proposed again.
CREATE UNIQUE INDEX mint_authorization_one_live ON mint_authorization (tranche_id) WHERE status <> 'REJECTED';
