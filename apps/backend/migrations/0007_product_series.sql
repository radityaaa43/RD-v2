-- Product and Series management (#89, spec §2.1, §2.5). A Product is configuration only: creating one deploys nothing.
ALTER TABLE product
  ADD COLUMN preset text NOT NULL CHECK (preset IN ('SRBI', 'SBN')),
  ADD COLUMN asset_template text NOT NULL,
  ADD COLUMN contract_module text NOT NULL, -- an approved Contract Module version, such as discount-module/1.0.0
  ADD COLUMN configuration jsonb NOT NULL, -- the preset's values, copied, so a later preset change never alters this Product
  ADD COLUMN maker_id uuid NOT NULL REFERENCES app_user,
  ADD CONSTRAINT product_name_unique UNIQUE (name);

CREATE TABLE series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES product,
  series_code text NOT NULL UNIQUE, -- from the Product's Series code pattern; immutable
  sequence int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX series_page ON series (created_at, id);

-- One row per terms version. An approved version is pinned to IPFS (BDT document and Terms Manifest) and never changes.
CREATE TABLE series_terms (
  series_id uuid NOT NULL REFERENCES series,
  version int NOT NULL,
  terms jsonb NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'REJECTED')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  issuer_representative_id uuid REFERENCES app_user,
  bdt_cid text,
  terms_manifest_cid text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (series_id, version),
  -- Nobody decides their own submission, and the issuer's approval is never the BI Approver's (spec §6.5).
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK (issuer_representative_id IS NULL OR issuer_representative_id NOT IN (maker_id, checker_id)),
  CHECK ((status = 'APPROVED') = (terms_manifest_cid IS NOT NULL AND bdt_cid IS NOT NULL))
);

-- At most one terms version of a Series is open at a time.
CREATE UNIQUE INDEX series_terms_one_open ON series_terms (series_id)
  WHERE status IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL');

-- Earlier versions stay available for audit and reconstruction: an approved version is never changed or removed.
CREATE FUNCTION refuse_approved_terms_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'APPROVED' THEN
    RAISE EXCEPTION 'an approved terms version is never changed or removed';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE TRIGGER series_terms_approved_immutable BEFORE UPDATE OR DELETE ON series_terms
  FOR EACH ROW EXECUTE FUNCTION refuse_approved_terms_change();
