-- Secondary FoP settlement (spec §5.7, §5.8 agreement): banks agree a trade by signed Business Messages BI never sees; the
-- seller's backend then makes one Noto transfer between the two DFABI Holding Wallets. Each bank keeps its own side here:
-- the seller from its approved Trade Proposal, the buyer from trade.proposal. One row per trade holds its latest version.
CREATE TABLE secondary_trade (
  trade_id uuid PRIMARY KEY, -- the seller's first Trade Proposal Instruction
  side text NOT NULL CHECK (side IN ('SELL', 'BUY')),
  seller text NOT NULL,
  buyer text NOT NULL,
  series_code text NOT NULL,
  series_instance text NOT NULL, -- bytes32 Asset Instance id of the Series
  settlement_mode text NOT NULL CHECK (settlement_mode IN ('FOP')),
  version int NOT NULL CHECK (version > 0),
  nominal numeric(30, 0) NOT NULL CHECK (nominal > 0), -- rupiah
  settlement_date date NOT NULL,
  calendar_version int NOT NULL,
  deadline timestamptz NOT NULL, -- the FoP trade deadline the seller's backend enforces
  salt text NOT NULL, -- of this version's commitments
  commitment text NOT NULL, -- this version's TradeProposal commitment
  status text NOT NULL CHECK (status IN ('PROPOSED', 'ACCEPTED', 'TRANSFER_PENDING', 'LEDGER_SETTLED', 'SETTLED', 'REJECTED', 'EXPIRED', 'FAILED')),
  history jsonb NOT NULL,
  acceptance jsonb, -- the Trade Acceptance: version, commitment, messageId
  failure text,
  finality jsonb, -- the transfer: transactionHash, blockNumber
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX secondary_trade_open ON secondary_trade (status, created_at);
