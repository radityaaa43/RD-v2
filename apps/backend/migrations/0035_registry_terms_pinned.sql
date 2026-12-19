-- Each Organization's IPFS node pins what concerns it (spec §2.10): the backend records when it pinned an Asset
-- Instance's Terms Manifest and BDT document on its own node.
ALTER TABLE registry_instance ADD COLUMN terms_pinned_at timestamptz;
