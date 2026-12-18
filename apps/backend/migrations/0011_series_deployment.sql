-- A DFABI Series as its own Asset Instance (#91, spec §4.2, §5.1), its registry metadata, and its Tranche.
ALTER TABLE asset_instance
  ADD COLUMN series_id uuid REFERENCES series, -- absent for RD
  ADD COLUMN terms_version int, -- the approved terms version the instance is bound to
  ADD COLUMN module_address text,
  ADD FOREIGN KEY (series_id, terms_version) REFERENCES series_terms,
  ADD CHECK ((series_id IS NULL) = (terms_version IS NULL));

-- Registry metadata (spec §2.6); null where the registry holds zero (RD, or no freeze window).
ALTER TABLE registry_instance
  ADD COLUMN trading_cutoff timestamptz,
  ADD COLUMN maturity_date timestamptz,
  ADD COLUMN freeze_window_start timestamptz,
  ADD COLUMN freeze_window_end timestamptz;

-- A Tranche of a deployed Series (spec §2.1, §6.2): its Tranche Reference and approved cap, approved under maker-checker
-- on the Series' hook. The cap is fixed once approved.
CREATE TABLE tranche (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_instance_id uuid NOT NULL REFERENCES asset_instance,
  tranche_reference text NOT NULL UNIQUE,
  cap numeric(30, 0) NOT NULL CHECK (cap > 0), -- Nominal in rupiah
  status text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  approval jsonb, -- the hook's approveTranche transaction id, hash and block
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- Core holds one Tranche per Asset Instance; a reopening adds another and is [Extended] (spec §1, AC-X.1).
CREATE UNIQUE INDEX tranche_first_only ON tranche (asset_instance_id) WHERE status <> 'REJECTED';
CREATE INDEX tranche_page ON tranche (created_at, id);

CREATE FUNCTION refuse_approved_tranche_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'APPROVED' THEN
    RAISE EXCEPTION 'an approved Tranche is never changed or removed';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE TRIGGER tranche_approved_immutable BEFORE UPDATE OR DELETE ON tranche
  FOR EACH ROW EXECUTE FUNCTION refuse_approved_tranche_change();
