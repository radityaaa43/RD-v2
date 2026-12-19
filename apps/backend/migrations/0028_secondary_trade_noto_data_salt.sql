-- The NotoData commitment of a FoP transfer has its own 32-byte CSPRNG salt (spec §2.8: one salt per commitment), set
-- when the transfer is about to be created; the Trade Proposal salt binds only the trade commitment.
ALTER TABLE secondary_trade ADD COLUMN noto_data_salt text;
