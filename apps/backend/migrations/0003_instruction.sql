-- Business instructions under maker-checker (#73, spec §6.5). An instruction is never edited: an approval binds it.
CREATE TABLE instruction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  maker_id uuid NOT NULL REFERENCES app_user,
  checker_id uuid REFERENCES app_user,
  signing_identity text, -- resolved by the backend on approval, never supplied by a client
  method text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK ((status = 'pending') = (checker_id IS NULL)),
  CHECK ((status = 'approved') = (signing_identity IS NOT NULL))
);

CREATE INDEX instruction_page ON instruction (created_at, id);
