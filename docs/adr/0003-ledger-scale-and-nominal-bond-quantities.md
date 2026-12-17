# Ledger Scale 4 with Nominal Bond Quantities

Noto reports 4 decimals for every token and cannot be configured, and RD and every DFABI Series meet in the same DvP. We decided that RD and DFABI both use ledger scale 4 (one raw unit = Rp0.0001), that DFABI quantities are nominal face amounts in rupiah rather than counts of notes, and that business cash amounts are settled only in whole sen (multiples of 100 raw units). This keeps every tool that reads Noto's `decimals()` correct, matches how bonds are held and allotted (by nominal), and gives one numeric scale across both legs. All financial calculation and rounding happen off-ledger in exact arithmetic; the ledger validates approved amounts, precision and denomination but never recomputes a formula, and an atom binds the exact amounts of its Award. The scale is fixed once an Asset Instance is active: changing it would re-scale every balance and is not a configuration change.

## Considered Options

- **1 raw unit = Rp1**: rejected; cannot represent sen, and tools reading `decimals()` would show Rp1 as 0.0001.
- **1 raw unit = Rp0.01**: rejected; matches the IDR minor unit but still contradicts `decimals() = 4`.
- **One bond unit = one note** (unit-count representation): rejected; displays wrongly under `decimals() = 4` and departs from nominal-based holding and allotment. Denomination becomes a policy enforced by hooks instead.

## Consequences

- Hooks reject RD settlement amounts that are not whole sen and DFABI movements that are not multiples of the Series denomination.
- Per-winner auction prices need no on-ledger price: the atom carries the Award's exact RD amount and nominal. `BondTracker`'s per-unit face value and per-round price are replaced.
- Raw amounts exceed JavaScript's safe integer range (Rp100 trillion = 10^18 raw), so applications must use BigInt or decimal strings.
