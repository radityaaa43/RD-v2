-- A second person approves a Product before a Series can be prepared from it. The Products held so far stay in use: they are
-- APPROVED with no checker. A rejected Product gives its name back.
ALTER TABLE product
  ADD COLUMN status text NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  ADD COLUMN checker_id uuid REFERENCES app_user,
  ADD COLUMN rejection_reason text,
  ADD COLUMN decided_at timestamptz,
  ADD CHECK (checker_id IS NULL OR checker_id <> maker_id),
  DROP CONSTRAINT product_name_unique;
ALTER TABLE product ALTER COLUMN status SET DEFAULT 'PENDING_APPROVAL';
CREATE UNIQUE INDEX product_name_unique ON product (name) WHERE status <> 'REJECTED';
