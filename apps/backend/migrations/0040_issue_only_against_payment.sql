-- Units come into being only in the atom that pays for them (ADR-0026): there is no inventory to mint first or to burn
-- afterwards, so a mint authorization is the approval to issue a Tranche's Awards and has no mint of its own.
DROP TABLE inventory_burn;
ALTER TABLE mint_authorization DROP COLUMN minted;

-- The time of day a settlement day's deadline falls on is a parameter of the Business Calendar: the versions held so far
-- take the sandbox's value.
UPDATE calendar_version SET calendar = calendar || '{"cutOffWarning": "16:00"}' WHERE NOT calendar ? 'cutOffWarning';
UPDATE calendar_change SET proposal = proposal || '{"cutOffWarning": "16:00"}' WHERE NOT proposal ? 'cutOffWarning';

-- A redemption is BI's alone: its burn and its payment are one transaction, and the bank offers no lock of its own.
ALTER TABLE redemption DROP COLUMN offer, DROP COLUMN dfabi_lock, DROP COLUMN bank_executor;
