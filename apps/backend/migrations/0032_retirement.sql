-- Retirement of a DFABI Series (#102, spec §5.11, FR-12, AC-12.1, ADR-0011): a BI Operator requests it once every ledger and
-- application condition holds, a different BI Approver approves, and for SBN the Issuer Representative too. BI's backend then
-- checks every condition again after a fresh reconciliation run, moves the hook to RETIRED (bi.policy.admin) and mirrors it in
-- the registry (bi.asset.registrar). Retirement changes status only: nothing about the Asset Instance is deleted.
CREATE TABLE retirement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_instance_id uuid NOT NULL REFERENCES asset_instance,
  status text NOT NULL DEFAULT 'PENDING_APPROVAL'
    CHECK (status IN ('PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'RETIRED', 'REJECTED')),
  conditions jsonb NOT NULL, -- the conditions as checked when the request was made
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  issuer_representative_id uuid REFERENCES app_user,
  reconciliation_run_id uuid REFERENCES reconciliation_run, -- the clean run the retirement relied on
  hook_receipt jsonb, -- the hook's setStatus(RETIRED) transaction (hash, block)
  registry_receipt jsonb, -- the registry's setStatus(RETIRED) transaction (hash, block)
  failure text, -- why an approved retirement waits; cleared on progress
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  retired_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK (issuer_representative_id IS NULL OR issuer_representative_id NOT IN (maker_id, checker_id))
);

-- One live retirement per Asset Instance; a rejected one may be requested again.
CREATE UNIQUE INDEX retirement_one_live ON retirement (asset_instance_id) WHERE status <> 'REJECTED';

-- Irreversible: a RETIRED row is never changed or removed.
CREATE FUNCTION refuse_retired_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'RETIRED' THEN
    RAISE EXCEPTION 'a retirement is irreversible';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE TRIGGER retirement_irreversible BEFORE UPDATE OR DELETE ON retirement
  FOR EACH ROW EXECUTE FUNCTION refuse_retired_change();

-- A run also starts right before a Retirement takes effect.
ALTER TABLE reconciliation_run DROP CONSTRAINT reconciliation_run_trigger_check;
ALTER TABLE reconciliation_run ADD CONSTRAINT reconciliation_run_trigger_check CHECK (trigger IN ('RESTART', 'INTERVAL', 'CHECKPOINT', 'CORRECTION', 'RETIREMENT'));
