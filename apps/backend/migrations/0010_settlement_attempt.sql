-- RD Issuance failure handling (#80, spec §5.2, §2.9, §9.2). The compensation path void-before-compensate, the escalation
-- time, and the Settlement Attempt record an issuance runs as.
ALTER TABLE conversion DROP CONSTRAINT conversion_status_check;
ALTER TABLE conversion ADD CONSTRAINT conversion_status_check CHECK (status IN (
  'ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED', 'REJECTED',
  'VOID_PENDING', 'VOIDED', 'REVERSAL_PENDING', 'COMPENSATED'
));
ALTER TABLE conversion
  ADD COLUMN overdue_at timestamptz, -- past the conversion settlement time limit: escalated, never proof of failure
  ADD COLUMN reversal_confirmation jsonb, -- BI: the verified Mock RTGS reversal of the debit
  DROP COLUMN mint_receipt; -- now the Settlement Attempt's transactions

-- One try at settling a business obligation (spec §2.9). The Recovery Engine decides its status from canonical state.
CREATE TABLE settlement_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_type text NOT NULL, -- 'rd.issuance'
  business_reference text NOT NULL, -- the Conversion Reference
  attempt_number int NOT NULL DEFAULT 1,
  signing_identities text[] NOT NULL,
  idempotency_keys jsonb NOT NULL, -- per boundary: the same key always binds the same payload (spec §7.3)
  transactions jsonb NOT NULL DEFAULT '{}', -- ledger transactions by step: receipts, progress only
  deadline timestamptz NOT NULL, -- an escalation limit, not proof of failure
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'UNKNOWN', 'SETTLED', 'FAILED', 'CANCELLED')),
  finality jsonb, -- canonical finality evidence
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operation_type, business_reference, attempt_number)
);

-- An approval binds the method; an off-ledger operation (the Mock RTGS reversal) binds no Signing Identity.
DO $$
DECLARE name text;
BEGIN
  SELECT conname INTO name FROM pg_constraint
   WHERE conrelid = 'instruction'::regclass AND pg_get_constraintdef(oid) LIKE '%signing_identity IS NOT NULL%';
  EXECUTE format('ALTER TABLE instruction DROP CONSTRAINT %I', name);
END $$;
ALTER TABLE instruction
  ADD CHECK ((status = 'approved') = (method IS NOT NULL)),
  ADD CHECK (status = 'approved' OR signing_identity IS NULL);
