-- Secondary DvP (#97, spec §5.8): the same trade row as FoP, with the agreed price and amounts, both prepared legs, both
-- parties' per-atom Signing Identities and the atom the seller creates. Statuses follow the §5.8 state machine.
ALTER TABLE secondary_trade DROP CONSTRAINT secondary_trade_settlement_mode_check;
ALTER TABLE secondary_trade ADD CONSTRAINT secondary_trade_settlement_mode_check CHECK (settlement_mode IN ('FOP', 'DVP'));
ALTER TABLE secondary_trade DROP CONSTRAINT secondary_trade_status_check;
ALTER TABLE secondary_trade ADD CONSTRAINT secondary_trade_status_check CHECK (status IN (
  'PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED',
  'REJECTED', 'EXPIRED', 'CANCELLING', 'RECOVERY_PENDING', 'CANCELLED', 'FAILED'
));
ALTER TABLE secondary_trade
  ADD COLUMN rd_instance text, -- DvP: bytes32 Asset Instance id of RD
  ADD COLUMN clean_price numeric(8, 4), -- DvP: percent of face
  ADD COLUMN accrued_interest numeric(40, 0), -- DvP: RD raw ledger units
  ADD COLUMN settlement_amount numeric(40, 0), -- DvP: RD raw ledger units, Nominal × clean price / 100 + accrued interest
  ADD COLUMN dfabi_lock jsonb, -- the seller's prepared DFABI leg: lockId, spendCall, cancelCall, spendOutputs
  ADD COLUMN rd_lock jsonb, -- the buyer's prepared RD leg
  ADD COLUMN seller_executor text, -- per-atom Signing Identity addresses: executors, and the only cancellers
  ADD COLUMN buyer_executor text,
  ADD COLUMN atom text, -- the RestrictedAtom the seller created
  ADD COLUMN atom_transaction text; -- the transaction whose AtomDeployed event names it (spec §5.0: verified before delegating)

-- A BI Policy Administrator's change to a Series' DFABI core hook (#97): market status or a bank's DFABI Holding Wallet
-- eligibility, made and checked as an Instruction, applied by `bi.policy.admin` under the Instruction's key.
CREATE TABLE dfabi_policy_change (
  instruction_id uuid PRIMARY KEY REFERENCES instruction,
  series_code text NOT NULL,
  change jsonb NOT NULL, -- { change: 'market', open } | { change: 'eligibility', organizationId, eligible }
  status text NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'FAILED')),
  failure text,
  transaction_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The Primary Award's atom, likewise proved by its factory's AtomDeployed event before either party delegates.
ALTER TABLE primary_award ADD COLUMN atom_transaction text;

-- The Redemption atom (#101), likewise proved before either party delegates.
ALTER TABLE redemption ADD COLUMN atom_transaction text;
