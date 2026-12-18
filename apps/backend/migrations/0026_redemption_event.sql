-- Maturity and Redemption (#101, spec §5.10). BI holds each Redemption Event: its Checkpoint snapshot at the trading
-- cutoff, its approvals and its one funding; every Organization holds the per-holder Redemptions it takes part in (BI all,
-- a bank its own), each settled by one atom per attempt, its Payment Authorization reserved, consumed or released.
CREATE TABLE redemption_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id text NOT NULL, -- bytes32: keccak256 of '<instance id>/redemption'
  instance_id text NOT NULL,
  series_code text NOT NULL,
  status text NOT NULL CHECK (status IN ('SNAPSHOT_FAILED', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'FUNDED', 'SETTLED', 'REJECTED')),
  issuer_account text NOT NULL, -- the Mock RTGS account funding it: the Government for SBN, BI Monetary Operations for SRBI
  trading_cutoff bigint NOT NULL, -- the Redemption checkpoint instant, Besu seconds (registry tradingCutoff)
  maturity_date bigint NOT NULL, -- Besu seconds (registry maturityDate)
  checkpoint jsonb, -- the Checkpoint block: number, hash and timestamp
  holdings jsonb, -- eligible Nominal per holder at the Checkpoint (unlocked and locked, raw units)
  total numeric(78, 0), -- RD, raw units: the principal of every Redemption Entitlement
  conversion_reference text, -- the funding Conversion Reference, once at Mock RTGS and in the RD hook
  funding jsonb, -- the Mock RTGS confirmation and the final mint to bi.rd.treasury
  failure jsonb,
  maker_id uuid REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  issuer_representative_id uuid REFERENCES app_user,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK (issuer_representative_id IS NULL OR (issuer_representative_id <> maker_id AND issuer_representative_id <> checker_id))
);

-- One live Redemption Event per Asset Instance; failed and rejected ones stay as history.
CREATE UNIQUE INDEX redemption_event_live ON redemption_event (event_id) WHERE status NOT IN ('SNAPSHOT_FAILED', 'REJECTED');

CREATE TABLE redemption (
  entitlement_id text PRIMARY KEY, -- bytes32: keccak256 of '<event id>/<Organization id>'; also the Payment Authorization id
  event_id text NOT NULL,
  reference text NOT NULL, -- the Settlement Attempts' business reference
  instance_id text NOT NULL,
  rd_instance text NOT NULL,
  series_code text NOT NULL,
  organization_id text NOT NULL, -- the holder
  beneficiary text NOT NULL, -- its RD Settlement Wallet address
  nominal numeric(78, 0) NOT NULL, -- DFABI at the Checkpoint, raw units: what it burns
  amount numeric(78, 0) NOT NULL, -- RD principal, raw units: what it is paid
  maturity_date bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('OPEN', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED', 'RECOVERY_PENDING')),
  authorization_status text CHECK (authorization_status IN ('AUTHORIZED', 'RESERVED', 'CONSUMED', 'RELEASED')), -- BI only
  history jsonb NOT NULL DEFAULT '[]',
  attempt_number int NOT NULL DEFAULT 0, -- the bank's attempt the legs belong to
  offer jsonb, -- BI: the bank's latest redemption.prepared, taken once the Redemption is OPEN
  deadline timestamptz, -- D_redemption of the attempt
  dfabi_lock jsonb, -- the holder's burn-lock: lockId, spendCall, cancelCall
  rd_lock jsonb, -- BI's Treasury lock: lockId, spendCall, cancelCall, spendOutputs
  bank_executor text,
  atom text,
  finality jsonb,
  failure text,
  message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
