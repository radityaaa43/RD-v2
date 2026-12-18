-- Primary Award settlement (spec §5.6, ADR-0008): BI mints the Tranche's awarded total to its Custodian Wallet, then each
-- approved Award settles as one atomic DvP. Both sides keep the Award here: BI from Mock D-ETP, the winning bank from
-- award.notification. Locks and the atom are tracked on the Settlement Attempt; settlement status comes from the ledger.

-- The canonical mint evidence: the Noto Transfer of the mint in a confirmed block (transaction hash, block).
ALTER TABLE mint_authorization ADD COLUMN minted jsonb;

CREATE TABLE primary_award (
  award_reference text PRIMARY KEY, -- Mock D-ETP's Award reference
  organization_id text NOT NULL, -- the winning bank
  auction_id uuid NOT NULL,
  bid_id uuid NOT NULL, -- the bank's own bid (its Instruction id)
  series_code text NOT NULL,
  series_instance text NOT NULL, -- bytes32 Asset Instance id of the Series
  rd_instance text NOT NULL,
  tranche_reference text NOT NULL,
  nominal numeric(30, 0) NOT NULL CHECK (nominal > 0), -- rupiah
  price text NOT NULL, -- percent of face
  settlement_amount numeric(78, 0) NOT NULL CHECK (settlement_amount > 0 AND settlement_amount % 100 = 0), -- RD raw units
  settlement_date date NOT NULL,
  calendar_version int NOT NULL,
  deadline timestamptz NOT NULL, -- D_trade of the attempt, the atom's guard deadline
  salt text NOT NULL,
  commitment text NOT NULL, -- the Award commitment the atom binds
  status text NOT NULL CHECK (status IN ('AWARDED', 'NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING',
    'LEDGER_SETTLED', 'SETTLED', 'CANCELLING', 'RECOVERY_PENDING', 'CANCELLED', 'FAILED')),
  history jsonb NOT NULL,
  dfabi_lock jsonb, -- BI's prepared DFABI leg: lockId, spendOutputs (and on BI spendCall, cancelCall)
  rd_lock jsonb, -- the bank's prepared RD leg: lockId, spendCall, cancelCall, spendOutputs
  bank_executor text, -- the bank's per-atom Signing Identity address
  atom text,
  failure text, -- why the last step waits; cleared on progress
  finality jsonb, -- the executed atom's transaction
  message_id uuid, -- the Business Message this side received from the other (award.prepared on BI, award.notification on the bank)
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX primary_award_page ON primary_award (created_at, award_reference);
