-- Automatic Coupon Events, coupon funding and Coupon Payments (#100, spec §5.9). Approve once, execute automatically,
-- control by exception: BI's scheduler takes the snapshot and registers the Coupon Event with no approval (CALCULATED →
-- REGISTERED). A REGISTERED event is funded once from the Government account under one funding Conversion Reference, its
-- Payment Authorizations are registered in the RD hook, and on the payment date each Entitlement is paid by a COUPON
-- transfer from the Treasury Wallet. An anomaly holds the payment until a maker-checker override releases it. A bank
-- records its Entitlement's calculation details and BI's confirmation that it is paid.
ALTER TABLE coupon_event DROP CONSTRAINT coupon_event_status_check;
DROP INDEX coupon_event_live;
-- Coupon Events decided under the retired manual approval.
UPDATE coupon_event SET status = 'CALCULATED' WHERE status = 'PENDING_APPROVAL';
UPDATE coupon_event SET status = 'REGISTERED' WHERE status = 'APPROVED';
UPDATE coupon_event SET status = 'SNAPSHOT_FAILED', failure = '{"code": "rejected", "message": "Rejected under the retired manual approval"}'
 WHERE status = 'REJECTED';
ALTER TABLE coupon_event
  ADD CONSTRAINT coupon_event_status_check CHECK (status IN ('SNAPSHOT_FAILED', 'CALCULATED', 'REGISTERED')),
  ADD COLUMN released_at timestamptz, -- BI: when an approved coupon-event.retry override released this event's hold
  ADD COLUMN payment_status text CHECK (payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'AUTHORIZATION_PENDING', 'SCHEDULED', 'PAYING', 'CLOSED')),
  ADD COLUMN calculation jsonb, -- the annual rate and the coupon period the Entitlements were calculated for
  ADD COLUMN funding jsonb, -- BI: the funding Conversion Reference, its salt and commitment, the Mock RTGS confirmation, the mint
  ADD COLUMN payment_authorization jsonb, -- BI: the authorizeCouponPayments transaction and the commitment the RD hook holds
  ADD COLUMN payment_failure text; -- BI: what the funding or the closing waits on
-- One live Coupon Event per coupon date of an Asset Instance; held snapshots stay as history.
CREATE UNIQUE INDEX coupon_event_live ON coupon_event (event_id) WHERE status IN ('CALCULATED', 'REGISTERED');

ALTER TABLE entitlement
  DROP CONSTRAINT entitlement_status_check,
  ADD CONSTRAINT entitlement_status_check CHECK (status IN ('CALCULATED', 'APPROVED', 'AUTHORIZED', 'PAYMENT_PENDING', 'PAID', 'DISPUTED', 'PAYMENT_BLOCKED', 'RETRY_PENDING')),
  ADD COLUMN payment jsonb; -- the COUPON transfer in a confirmed block, and whether the bank was told after reconciliation
