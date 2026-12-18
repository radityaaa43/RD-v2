-- RD Redemption (#84, spec §5.4, ADR-0007): final burn first, Giro credit second. Both sides keep it in `conversion`.
ALTER TABLE conversion DROP CONSTRAINT conversion_conversion_type_check;
ALTER TABLE conversion ADD CONSTRAINT conversion_conversion_type_check CHECK (conversion_type IN ('ISSUANCE', 'REDEMPTION'));
ALTER TABLE conversion DROP CONSTRAINT conversion_status_check;
ALTER TABLE conversion ADD CONSTRAINT conversion_status_check CHECK (status IN (
  'ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED', 'REJECTED',
  'VOID_PENDING', 'VOIDED', 'REVERSAL_PENDING', 'COMPENSATED',
  'REDEMPTION_REQUESTED', 'LOCKED', 'DELEGATED', 'BURNED', 'CREDIT_PENDING', 'REDEEMED', 'CANCELLED'
));
ALTER TABLE conversion
  ADD COLUMN burn_lock jsonb, -- the bank's burn-lock: lockId, spendCall (the burn), cancelCall (the return)
  ADD COLUMN credit_confirmation jsonb, -- BI: the verified Mock RTGS credit of the Giro Account
  ADD COLUMN cancel_requested_at timestamptz; -- the bank asked to cancel before the burn is final
