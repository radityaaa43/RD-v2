-- A Wallet may be suspended: it starts nothing new, but is paid and pays what it owes. No version before this one had any.
UPDATE rd_policy_version SET policy = policy || '{"suspendedWallets": []}' WHERE NOT policy ? 'suspendedWallets';
