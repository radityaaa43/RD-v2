-- Primary Award recovery (#94, spec §5.6, AC-07.3): while CANCELLING, the terminal status the Award ends in once every lock
-- of it is released on the ledger: FAILED when this side never settled anything and was refused, else CANCELLED.
ALTER TABLE primary_award ADD COLUMN ending text CHECK (ending IN ('CANCELLED', 'FAILED'));
