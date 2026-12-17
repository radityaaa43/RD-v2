# RD-v2

Decentralized Rupiah Digital (RD) and DFABI sandbox on Paladin (Noto + Pente) over the existing Besu network of
[Rupiah-Digital-Eksplorasi](https://github.com/KPID-poc/Rupiah-Digital-Eksplorasi) (`platforms/besu-paladin`).
Each bank runs its own frontend, app DB and Paladin node; policy runs in Pente private contracts as Noto hooks.

Use cases: BI issues RD; BI issues DFABI (SRBI, SBN) to itself; BI awards DFABI to banks (DvP); RD transfer; DFABI
transfer; coupon payment; redemption; maturity; BI asset factory (pick an asset type in the UI, deploy it).

Status: planning. Research: [`docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md`](docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md)
(repo paths in it refer to Rupiah-Digital-Eksplorasi).
