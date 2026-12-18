-- Coupon funding and Coupon Payments (#100, spec §5.9 steps 6, 7 and 9). On BI an APPROVED Coupon Event is funded once
-- from the Government account under one funding Conversion Reference, its Payment Authorizations are registered in the RD
-- hook, and each Entitlement is paid by a COUPON transfer from the Treasury Wallet. A bank records BI's word that its
-- Entitlement is paid.
ALTER TABLE coupon_event
  ADD COLUMN payment_status text CHECK (payment_status IN ('FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'AUTHORIZATION_PENDING', 'PAYING', 'CLOSED')),
  ADD COLUMN funding jsonb, -- BI: the funding Conversion Reference, its salt and commitment, the Mock RTGS confirmation, the mint
  ADD COLUMN payment_authorization jsonb, -- BI: the authorizeCouponPayments transaction and the commitment the RD hook holds
  ADD COLUMN payment_failure text; -- BI: what the funding or the closing waits on

ALTER TABLE entitlement
  DROP CONSTRAINT entitlement_status_check,
  ADD CONSTRAINT entitlement_status_check CHECK (status IN ('CALCULATED', 'APPROVED', 'AUTHORIZED', 'PAYMENT_PENDING', 'PAID', 'DISPUTED', 'PAYMENT_BLOCKED', 'RETRY_PENDING')),
  ADD COLUMN payment jsonb; -- the COUPON transfer in a confirmed block: transaction hash and block number
