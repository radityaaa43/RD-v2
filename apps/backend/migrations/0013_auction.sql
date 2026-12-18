-- A bank's side of the Auction (#92, spec §2.10, §5.5): the Auctions BI told it of and its own bids. BI keeps neither:
-- Mock D-ETP is the source of truth for Auctions, bids and Awards (§3.5).
CREATE TABLE auction (
  id uuid PRIMARY KEY, -- Mock D-ETP's Auction id
  announcement jsonb NOT NULL, -- the auction.announcement payload as BI signed it
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bid (
  id uuid PRIMARY KEY, -- the approved Instruction's id; BI and Mock D-ETP know the bid by it
  auction_id uuid NOT NULL REFERENCES auction,
  nominal numeric(38, 0) NOT NULL CHECK (nominal > 0), -- rupiah
  price text,
  yield text,
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED', 'ACCEPTED', 'REFUSED')),
  reason text, -- Mock D-ETP's reason for a refusal
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(price, yield) = 1)
);
CREATE INDEX bid_created ON bid (created_at);
