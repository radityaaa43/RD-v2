-- The RD payment queue (ADR-0025): a transfer a bank cannot pay at once waits in the RD obligation module, and BI debits the
-- bank when its turn comes, exactly as the bank signed.

-- On the payer's bank: the place it gave the transfer, and the entry it signed.
ALTER TABLE rd_transfer
  ADD COLUMN urgent boolean NOT NULL DEFAULT false,
  ADD COLUMN priority integer NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 9),
  ADD COLUMN purpose_code text NOT NULL DEFAULT 'CASH',
  ADD COLUMN settle_or_reject boolean NOT NULL DEFAULT false,
  ADD COLUMN debit_id text, -- the digest the bank signed
  ADD COLUMN debit_expiry timestamptz,
  ADD COLUMN order_changes integer NOT NULL DEFAULT 0, -- the ones BI applied: each signature carries its number
  ADD COLUMN change_refusal text, -- why BI refused the last change
  ADD COLUMN pending_change jsonb; -- approved, not answered by BI yet: { kind: 'CANCEL' } or { kind: 'ORDER', urgent, priority }, `sent` once signed
ALTER TABLE rd_transfer DROP CONSTRAINT rd_transfer_status_check;
ALTER TABLE rd_transfer ADD CHECK (status IN ('PENDING', 'UNKNOWN', 'QUEUED', 'SETTLED', 'FAILED', 'REJECTED', 'CANCELLED'));

-- On BI: every bank's entries.
CREATE TABLE rd_debit (
  payer text NOT NULL,
  transfer_id uuid NOT NULL, -- the payer's
  payee text NOT NULL,
  debit_id text UNIQUE, -- the entry's id in the module, once BI computed it
  urgent boolean NOT NULL,
  priority integer NOT NULL,
  amount numeric(78, 0) NOT NULL,
  expiry timestamptz NOT NULL,
  purpose_code text NOT NULL,
  contract_ref text NOT NULL,
  nonce text NOT NULL,
  signature text NOT NULL,
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'WAITING', 'SETTLED', 'REJECTED', 'CANCELLED')),
  reason text, -- why it waits or was refused; told to the payer
  change jsonb, -- the payer's signed change, until it is on the ledger: { kind, urgent, priority, number, signature }
  paying boolean NOT NULL DEFAULT false, -- the debit was sent and its outcome is not recorded yet
  transaction_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payer, transfer_id)
);
CREATE INDEX ON rd_debit (payer) WHERE status IN ('RECEIVED', 'WAITING');

-- On BI: payees that no longer expect the RD of a DvP whose deadline passed.
CREATE TABLE rd_acceptance_withdrawal (
  payee text NOT NULL,
  nonce text NOT NULL,
  payer text NOT NULL,
  amount numeric(78, 0) NOT NULL,
  deadline bigint NOT NULL,
  signature text NOT NULL,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payee, nonce)
);

-- The seller's acceptance of the RD leg, on both banks: { nonce, signature }.
ALTER TABLE secondary_trade
  ADD COLUMN rd_acceptance jsonb,
  ADD COLUMN rd_acceptance_withdrawn boolean NOT NULL DEFAULT false;
