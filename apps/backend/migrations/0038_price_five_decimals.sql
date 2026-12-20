-- Prices and yields carry five decimals. A numeric column rounds further decimals without an error, so the clean price of a
-- trade, which both banks commit to, must hold all of them.
ALTER TABLE secondary_trade ALTER COLUMN clean_price TYPE numeric(9, 5);
