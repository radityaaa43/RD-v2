-- RD transfers between banks (#82, spec §5.3) in a bank's backend. OUTGOING: an approved rd.transfer Instruction, run as a
-- Settlement Attempt (operation type rd.transfer, business reference = id). INCOMING: RD another bank paid to this bank's
-- RD Settlement Wallet, recorded from canonical Noto state on this bank's own node after finality.
CREATE TABLE rd_transfer (
  id uuid PRIMARY KEY, -- OUTGOING: the Instruction's id
  direction text NOT NULL CHECK (direction IN ('OUTGOING', 'INCOMING')),
  wallet text NOT NULL, -- this bank's RD Settlement Wallet
  counterparty text, -- OUTGOING: the payee bank; INCOMING: null, the ledger does not show the payer to the payee
  counterparty_wallet text,
  amount numeric(78, 0) NOT NULL CHECK (amount > 0 AND amount % 100 = 0), -- raw ledger units, whole sen
  business_date date NOT NULL, -- the WIB date the bank's daily and counterparty limits count it on
  salt text, -- OUTGOING: the NotoData commitment's salt and hash (spec §2.8); the commitment is the only Noto data
  commitment text,
  status text NOT NULL CHECK (status IN ('PENDING', 'UNKNOWN', 'SETTLED', 'FAILED')),
  failure text,
  finality jsonb, -- the transfer in a confirmed block: { transactionHash, blockNumber }
  transaction_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((direction = 'OUTGOING') = (counterparty IS NOT NULL AND commitment IS NOT NULL))
);

CREATE INDEX rd_transfer_page ON rd_transfer (created_at, id);
CREATE INDEX rd_transfer_day ON rd_transfer (business_date, counterparty) WHERE direction = 'OUTGOING';
CREATE UNIQUE INDEX rd_transfer_incoming ON rd_transfer (transaction_hash) WHERE direction = 'INCOMING';

-- The block of the instance's InstanceRegistered event: where a bank starts reading the instance's Noto events.
ALTER TABLE registry_instance ADD COLUMN registered_block bigint;
