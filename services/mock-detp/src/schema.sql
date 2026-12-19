-- Mock D-ETP's own database (spec §3.5, §5.5): the source of truth for Auctions, bids and Awards. Applied on every start,
-- so every statement is idempotent.
-- ponytail: one idempotent schema file, as Mock RTGS; switch to numbered migrations once a deployed schema must change.

-- Nominals are rupiah; prices and yields are percent, kept as sent (up to four decimals) and compared exactly.
CREATE TABLE IF NOT EXISTS auction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  series_code text NOT NULL,
  tranche_reference text NOT NULL,
  settlement_date date NOT NULL, -- the settlement date of its Awards, distinct from the bid window
  target_nominal numeric(38, 0) NOT NULL CHECK (target_nominal > 0),
  supply_cap numeric(38, 0) NOT NULL CHECK (supply_cap > 0), -- the Tranche's approved cap
  denomination numeric(38, 0) NOT NULL CHECK (denomination > 0),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL CHECK (window_end > window_start),
  method text NOT NULL CHECK (method IN ('MULTIPLE_PRICE', 'UNIFORM_PRICE')),
  quote text NOT NULL CHECK (quote IN ('PRICE', 'YIELD')),
  participants text[] NOT NULL CHECK (cardinality(participants) > 0), -- the eligible banks
  convention jsonb NOT NULL, -- the Series' calculation convention (packages/convention)
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The Awards under maker-checker: proposed by a BI Operator, approved by another User; approved, they never change.
  awards_status text CHECK (awards_status IN ('PROPOSED', 'APPROVED')),
  awards_maker uuid,
  awards_checker uuid,
  CHECK ((awards_status IS NULL) = (awards_maker IS NULL)),
  CHECK ((awards_status = 'APPROVED') = (awards_checker IS NOT NULL)),
  CHECK (awards_checker <> awards_maker)
);
-- A database from before the settlement date was named (decisions of 2026-12-18).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'auction' AND column_name = 'date') THEN
    ALTER TABLE auction RENAME COLUMN date TO settlement_date;
  END IF;
END $$;
ALTER TABLE auction ADD COLUMN IF NOT EXISTS convention jsonb;
CREATE INDEX IF NOT EXISTS auction_tranche ON auction (tranche_reference);

-- A competitive bid. The bidder is the Organization BI's backend authenticated; its reference is the bidder's idempotency key.
CREATE TABLE IF NOT EXISTS bid (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id uuid NOT NULL REFERENCES auction,
  bidder text NOT NULL,
  bid_reference text NOT NULL,
  nominal numeric(38, 0) NOT NULL CHECK (nominal > 0),
  price text,
  yield text,
  received_at timestamptz NOT NULL,
  CHECK (num_nonnulls(price, yield) = 1),
  UNIQUE (bidder, bid_reference)
);
-- Receipt order, the last tie-breaker of the ranking when two bids share a price or yield and a receipt time.
ALTER TABLE bid ADD COLUMN IF NOT EXISTS seq bigserial;

CREATE TABLE IF NOT EXISTS award (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  auction_id uuid NOT NULL REFERENCES auction,
  bid_id uuid NOT NULL UNIQUE REFERENCES bid,
  nominal numeric(38, 0) NOT NULL CHECK (nominal > 0),
  price text NOT NULL,
  yield text,
  settlement_amount numeric(38, 0) NOT NULL CHECK (settlement_amount > 0) -- raw ledger units (scale 4), whole sen
);

-- An approved Award is never edited or removed directly (AC-06.3).
CREATE OR REPLACE FUNCTION refuse_approved_award_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT awards_status FROM auction WHERE id = OLD.auction_id) = 'APPROVED' THEN
    RAISE EXCEPTION 'an approved Award cannot be edited' USING ERRCODE = 'P0001';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE OR REPLACE TRIGGER award_approved_immutable BEFORE UPDATE OR DELETE ON award
  FOR EACH ROW EXECUTE FUNCTION refuse_approved_award_change();
