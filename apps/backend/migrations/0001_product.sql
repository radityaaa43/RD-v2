-- Minimal Product table for the walking skeleton (#72); Product and Series management (#89) extends it.
CREATE TABLE product (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX product_page ON product (created_at, id);
