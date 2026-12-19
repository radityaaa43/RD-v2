-- A bank's own reconciler (D4, spec §9.5 item 3): its Primary Awards and DvP trades against their atom.
ALTER TABLE reconciliation_finding DROP CONSTRAINT reconciliation_finding_scope_check;
ALTER TABLE reconciliation_finding ADD CONSTRAINT reconciliation_finding_scope_check CHECK (scope IN (
  'RD_SUPPLY', 'RD_MIRROR', 'DFABI_DISTRIBUTION', 'DFABI_MIRROR', 'DFABI_SERIES', 'PAYMENT_AUTHORIZATION', 'SETTLEMENT_ATTEMPT', 'TRADE'
));
