-- BI replaces a module of the RD hook while RD circulates (ADR-0025): deployed beside the one in use, approved by two
-- persons for a set time, and in use from then on. Each row is one attempt, kept for good.
CREATE TABLE module_replacement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id text NOT NULL,
  module text NOT NULL,
  status text NOT NULL DEFAULT 'PREPARING' CHECK (status IN ('PREPARING', 'READY', 'APPROVED', 'CONFIRMED', 'DIFFERS', 'INSTALLED', 'CANCELLING', 'CANCELLED')),
  from_version text NOT NULL,
  to_version text NOT NULL,
  previous_address text, -- read from the hook
  address text,          -- of the new module
  carried jsonb NOT NULL DEFAULT '[]', -- the Wallets it was deployed with: [{organizationId, wallet, address}]
  policy_version integer, -- of the policy on the ledger when the two were compared
  notice_ms bigint NOT NULL, -- how long before its time a replacement is approved
  activate_at timestamptz,
  requested_by uuid NOT NULL REFERENCES app_user,
  instruction_id uuid REFERENCES instruction,
  failure text, -- what holds it up, or why it ended
  transaction_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One at a time.
CREATE UNIQUE INDEX ON module_replacement (instance_id) WHERE status NOT IN ('INSTALLED', 'CANCELLED');

-- On a bank: what BI announced.
CREATE TABLE module_notice (
  id uuid PRIMARY KEY, -- the replacement's
  module text NOT NULL,
  version text NOT NULL,
  activate_at timestamptz NOT NULL,
  cancelled boolean NOT NULL DEFAULT false
);
