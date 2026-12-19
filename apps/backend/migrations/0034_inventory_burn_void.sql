-- An approved inventory burn that can no longer run (its unsold inventory changed) is voided by a BI Approver, once
-- nothing was sent under its key: it no longer blocks a new proposal for the Tranche.
ALTER TABLE inventory_burn DROP CONSTRAINT inventory_burn_status_check;
ALTER TABLE inventory_burn ADD CONSTRAINT inventory_burn_status_check CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'VOIDED'));
DROP INDEX inventory_burn_one_live;
CREATE UNIQUE INDEX inventory_burn_one_live ON inventory_burn (tranche_id) WHERE status NOT IN ('REJECTED', 'VOIDED');
