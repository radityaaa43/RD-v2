-- Mock RTGS's own database (spec §3.5). Applied on every start, so every statement is idempotent.
-- ponytail: one idempotent schema file; switch to numbered migrations once a deployed schema must change.

-- Amounts are raw ledger units (scale 4, spec §2.7: Rp1 = 10,000), so the RD technical account compares directly with RD supply (§5.4).
CREATE TABLE IF NOT EXISTS account (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('giro', 'rd-technical', 'government', 'monetary-operations')),
  balance numeric(38, 0) NOT NULL CHECK (balance >= 0) -- no overdraft
);

-- Synthetic seed balances: Rp 10 T per bank, Government and Monetary Operations; the RD technical account starts empty (T = S = 0).
INSERT INTO account (id, name, kind, balance) VALUES
  ('giro.bri', 'Bank BRI Giro Account', 'giro', 100000000000000000),
  ('giro.mandiri', 'Bank Mandiri Giro Account', 'giro', 100000000000000000),
  ('giro.bca', 'Bank BCA Giro Account', 'giro', 100000000000000000),
  ('bi.rd.technical', 'BI RD technical account', 'rd-technical', 0),
  ('government.rkun', 'Rekening Kas Umum Negara', 'government', 100000000000000000),
  ('bi.monetary-operations', 'BI Monetary Operations', 'monetary-operations', 100000000000000000)
ON CONFLICT (id) DO NOTHING;

-- One debit, credit or reversal. Its id is the confirmation. A Conversion Reference has at most one movement per type (spec §7.3).
CREATE TABLE IF NOT EXISTS movement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL,
  type text NOT NULL CHECK (type IN ('debit', 'credit', 'reversal')),
  account_id text NOT NULL REFERENCES account,
  amount numeric(38, 0) NOT NULL CHECK (amount > 0),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  -- Keyed per type, not per reference: an Issuance debits a Giro Account and credits the RD technical account under one reference (§7.3).
  UNIQUE (reference, type)
);

-- The two balance changes of a movement: negative on the account debited, positive on the account credited.
CREATE TABLE IF NOT EXISTS entry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id uuid NOT NULL REFERENCES movement,
  account_id text NOT NULL REFERENCES account,
  amount numeric(38, 0) NOT NULL CHECK (amount <> 0),
  balance_after numeric(38, 0) NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS entry_page ON entry (at, id);
