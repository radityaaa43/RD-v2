-- RD conversion (#79, spec §5.2, §6.1 Conversion record). On BI: the saga per Conversion Reference. On a bank: its own
-- requests, with the outcome BI reported.
CREATE TABLE conversion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL, -- the requesting bank
  request_id text NOT NULL, -- the bank's idempotency key, unique per Organization and operation type
  conversion_type text NOT NULL CHECK (conversion_type IN ('ISSUANCE')),
  wallet text NOT NULL,
  amount numeric(78, 0) NOT NULL CHECK (amount > 0 AND amount % 100 = 0), -- raw ledger units, whole sen
  status text NOT NULL DEFAULT 'ISSUANCE_REQUESTED'
    CHECK (status IN ('ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED', 'REJECTED')),
  history jsonb NOT NULL DEFAULT jsonb_build_array(jsonb_build_object('status', 'ISSUANCE_REQUESTED', 'at', now())),
  reference text UNIQUE, -- the Conversion Reference: made by BI; on a bank, as BI reported it
  salt text, -- BI: the ConversionReference commitment's salt and hash, kept private
  commitment text,
  request_message_id uuid, -- BI: the conversion.request in the inbox, finalized with the mint
  rtgs_confirmation jsonb, -- BI: the verified Mock RTGS confirmation
  mint_receipt jsonb, -- BI: progress only, never finality
  finality jsonb, -- the Noto event in a confirmed block: transaction hash and block number
  failure text, -- why the last step stopped; cleared when a step succeeds
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, conversion_type, request_id)
);

CREATE INDEX conversion_page ON conversion (created_at, id);

-- Ledger event intake (spec §7.4): a persistent checkpoint per listener and every event it took, deduplicated.
CREATE TABLE ledger_checkpoint (
  listener text PRIMARY KEY,
  next_block bigint NOT NULL
);

CREATE TABLE ledger_event (
  listener text NOT NULL,
  transaction_hash text NOT NULL,
  log_index int NOT NULL,
  block_number bigint NOT NULL,
  event jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (listener, transaction_hash, log_index)
);

CREATE INDEX ledger_event_transaction ON ledger_event (transaction_hash);
