-- Several pauses may be in force at once, each for its own reason: each lift ends the one pause it names, and the hook opens
-- once none is left. Until now the latest row decided, so lifting one pause opened what another still held.
ALTER TABLE conversion_pause ADD COLUMN lift_id uuid REFERENCES conversion_pause; -- on a pause: the lift that ended it
ALTER TABLE dfabi_pause ADD COLUMN lift_id uuid REFERENCES dfabi_pause;

-- A lift so far ended every pause before it, on the hook too.
UPDATE conversion_pause p SET lift_id = (SELECT l.id FROM conversion_pause l WHERE NOT l.paused AND l.created_at > p.created_at ORDER BY l.created_at LIMIT 1)
 WHERE p.paused;
UPDATE dfabi_pause p SET lift_id = (SELECT l.id FROM dfabi_pause l WHERE l.series_code = p.series_code AND NOT l.paused AND l.created_at > p.created_at ORDER BY l.created_at LIMIT 1)
 WHERE p.paused;

-- A Series' pause may come from an approved Instruction too, not only from an incident.
ALTER TABLE dfabi_pause DROP CONSTRAINT dfabi_pause_check1;
ALTER TABLE dfabi_pause ADD CHECK (paused OR instruction_id IS NOT NULL);
