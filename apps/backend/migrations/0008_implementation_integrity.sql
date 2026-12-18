-- Implementation integrity monitoring (#103, spec §8.7): every backend's baseline and integrity status per Noto proxy, in
-- its registry read model (§3.3 "Asset Instance read model"), and the COMPROMISED status of BI's deployment record.
ALTER TABLE registry_instance
  ADD COLUMN baseline_implementation text, -- from the proxy's initialization `Upgraded` event, at deployment
  ADD COLUMN baseline_code_hash text,
  ADD COLUMN baseline_block bigint,
  ADD COLUMN upgrades_next_block bigint NOT NULL DEFAULT 0, -- the proxy's `Upgraded` events are read from here on
  ADD COLUMN integrity_status text NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (integrity_status IN ('UNVERIFIED', 'CLEAN', 'COMPROMISED')),
  ADD COLUMN last_clean_check jsonb, -- never updated once COMPROMISED: investigation evidence (§5.11)
  ADD COLUMN compromise jsonb, -- what was found, by whom, and the hook pause outcome
  ADD COLUMN compromised_at timestamptz;

ALTER TABLE asset_instance DROP CONSTRAINT asset_instance_status_check;
ALTER TABLE asset_instance ADD CONSTRAINT asset_instance_status_check
  CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'DEPLOYING', 'DEPLOYED', 'ACTIVE', 'ABANDONED', 'COMPROMISED'));
