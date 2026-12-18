-- Asset Instance deployment saga in BI's backend (#77, spec §5.1) and the registry read model of every backend (§4.4).
CREATE TABLE asset_instance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id text NOT NULL UNIQUE, -- bytes32 id on AssetRegistry
  series_code text NOT NULL,
  terms jsonb NOT NULL, -- the RD attribute schema of the Terms Manifest
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'DEPLOYING', 'DEPLOYED', 'ACTIVE', 'ABANDONED')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  terms_manifest_cid text,
  group_address text,
  hook_address text,
  noto_address text,
  failure text, -- why the last deployment run stopped; cleared when a run resumes
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (checker_id IS NULL OR checker_id <> maker_id)
);

-- A Series never has two live Asset Instances, whatever the retries (AC-02.4).
CREATE UNIQUE INDEX asset_instance_one_live ON asset_instance (series_code)
  WHERE status IN ('APPROVED', 'DEPLOYING', 'DEPLOYED', 'ACTIVE');
CREATE INDEX asset_instance_page ON asset_instance (created_at, id);

-- One row per completed saga step: never updated, so a resumed deployment skips it.
CREATE TABLE deployment_step (
  asset_instance_id uuid NOT NULL REFERENCES asset_instance,
  step text NOT NULL,
  position int NOT NULL,
  deployment_reference text NOT NULL, -- the Paladin idempotency key, or the CID for the Terms Manifest
  transaction_id text,
  receipt jsonb, -- base-ledger transaction hash and block
  contract_address text,
  verification jsonb NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_instance_id, step)
);

-- Asset Instances discovered from AssetRegistry by this backend's listener; the ledger stays the truth.
CREATE TABLE registry_instance (
  instance_id text PRIMARY KEY,
  series_code text NOT NULL,
  terms_version text NOT NULL,
  terms_manifest_cid text NOT NULL,
  module_version text NOT NULL,
  noto_address text NOT NULL,
  group_address text NOT NULL,
  hook_address text NOT NULL,
  status text NOT NULL,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  reconciled_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX registry_instance_page ON registry_instance (discovered_at, instance_id);

CREATE TABLE registry_checkpoint (
  registry text PRIMARY KEY,
  next_block bigint NOT NULL
);
