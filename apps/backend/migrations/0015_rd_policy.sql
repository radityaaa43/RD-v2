-- RD policy versions in BI's backend (#83, spec §6.2): the private audit trail of every policy change the RD hook
-- applied. The hook is the source of truth; a row is PENDING from before its ledger write until the write is known.
CREATE TABLE rd_policy_version (
  instance_id text NOT NULL, -- asset_instance.instance_id of RD
  version int NOT NULL, -- the hook's policyVersion from this change on
  status text NOT NULL CHECK (status IN ('PENDING', 'APPLIED')),
  change jsonb NOT NULL, -- what changed; { "change": "initialize" } for the deployment's first version
  policy jsonb NOT NULL, -- the whole policy in force from this version
  changed_by uuid REFERENCES app_user, -- NULL: the deployment saga
  transaction_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, version)
);
