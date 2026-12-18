-- An RD policy change is an rd.policy.change Instruction (FR-13, spec §3.3): its maker (changed_by), its checker and the
-- Instruction. NULL for the deployment's first version and for the compromise response's pause (spec §5.11).
ALTER TABLE rd_policy_version
  ADD COLUMN checker_id uuid REFERENCES app_user,
  ADD COLUMN instruction_id uuid REFERENCES instruction;
