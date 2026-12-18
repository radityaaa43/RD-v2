-- Coupon Events, their Record Date snapshot and Entitlements (#99, spec §5.9, §2.9). BI holds every Coupon Event with its
-- snapshot and the full Entitlement list; a bank holds only the Coupon Events BI notified it of, with its own Entitlements.
CREATE TABLE coupon_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id text NOT NULL, -- bytes32 on the Fixed Coupon Module: keccak256 of '<instance id>/coupon/<coupon date>'
  instance_id text NOT NULL, -- the Series' Asset Instance id on AssetRegistry
  series_code text NOT NULL,
  coupon_date date NOT NULL,
  record_date date NOT NULL,
  calendar_version int NOT NULL,
  status text NOT NULL CHECK (status IN ('SNAPSHOT_FAILED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  checkpoint jsonb, -- the Checkpoint block: number, hash and timestamp
  holdings jsonb, -- BI: eligible Nominal per holder at the Checkpoint (unlocked and locked, raw units)
  terms_reference text, -- keccak256 of the Terms Manifest CID in force
  batch_version int NOT NULL DEFAULT 1,
  salt text, -- BI only: the commitment salt stays with BI
  commitment text, -- the EntitlementBatch commitment
  total numeric(78, 0), -- RD, raw units: the sum of the rounded Entitlements
  failure jsonb, -- why the snapshot failed: code, message, detail
  maker_id uuid REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  registration jsonb, -- the registerCouponEvent transaction
  message_id uuid, -- bank: the entitlement.notification it came in
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- One live Coupon Event per coupon date of an Asset Instance; failed and rejected ones stay as history.
CREATE UNIQUE INDEX coupon_event_live ON coupon_event (event_id) WHERE status IN ('PENDING_APPROVAL', 'APPROVED');

CREATE TABLE entitlement (
  coupon_event_id uuid NOT NULL REFERENCES coupon_event,
  entitlement_id text NOT NULL, -- bytes32: keccak256 of '<event id>/<Organization id>'
  organization_id text NOT NULL, -- the beneficiary Organization
  beneficiary text NOT NULL, -- its RD Settlement Wallet address
  nominal numeric(78, 0) NOT NULL, -- DFABI at the Checkpoint, raw units
  amount numeric(78, 0) NOT NULL, -- RD, raw units, whole rupiah
  status text NOT NULL CHECK (status IN ('CALCULATED', 'APPROVED', 'DISPUTED')),
  failure text,
  PRIMARY KEY (coupon_event_id, entitlement_id)
);
