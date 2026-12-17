# Pre-deploy configuration fields per Asset Template: Cash Token and Fixed Income Bond

Date: 2026-12-17. Ticket: [#21](https://github.com/radityaaa43/RD-v2/issues/21). Status: research input for the template-driven asset-creation form. Nothing here was run against the cluster.

Scope, after the 2026-12-17 scope update on #21: two **Asset Templates**, **Cash Token** and **Fixed Income Bond**. **RD** is a **Product** on Cash Token. **SRBI** and **SBN** are **Products** on Fixed Income Bond. Roles and policy parameters are out of scope and belong to [#22](https://github.com/radityaaa43/RD-v2/issues/22). That covers Issuer and Minting Wallet identities, notary, custodian, hook group members, whitelist, limits and hours. §6 lists what this research found for #22.

**Summary.** A Cash Token needs only its identity (name, symbol, currency, ledger unit scale) and its conversion link to Mock RTGS. RD has no initial supply, no interest and no maturity: every unit comes from an RD Issuance. A Fixed Income Bond needs identity, face value per unit, issue (settlement) date, maturity date and a **pricing type**, either discount or coupon. A discount Product needs a discount convention: SRBI uses true discount on a 360-day basis. A coupon Product needs coupon rate, frequency, payment dates, first coupon date, day count, rounding and record-date offset. Only five business fields reach the ledger today, and they are fixed at deploy: Noto `name` and `symbol`, plus `BondTrackerPublic` `issueDate`, `maturityDate` and `faceValue`. `currencyToken` is derived. `discountPrice` and `minimumDenomination` are set per distribution round. No contract holds any coupon field. Three findings constrain the design:
1. Noto `decimals()` is hard-coded to 4, so the ledger unit scale is an app-level decision.
2. Primary auctions award each winner its own price, but `BondTracker` holds one price per round.
3. A new SBN Series gets its coupon rate only on auction day.

Conventions: **L** = ledger field, **B** = business field. "Fixed" means no setter exists or none should exist. Noto and the trackers can change only through a UUPS upgrade by the notary (`Noto.sol:167`), which is not a configuration path. Repo paths are relative to `Rupiah-Digital-Eksplorasi/platforms/besu-paladin/noto-pente/` at `ed4122a`. Upstream is `paladin@v1.0.0:` = `https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/`. Inference is marked *(inference)*. Unverified points are marked `?`.

## 1. Cash Token template

| Field | Meaning | Example | Required? | Fixed / changeable | B / L | Where stored | Source |
|---|---|---|---|---|---|---|---|
| Product | Preset this asset instantiates | `RD` | yes | fixed | B | app DB | [glossary](../../GLOSSARY.md) |
| Token name | Human name of the token | `Rupiah Digital` | yes | fixed | B→L | on-ledger: Noto `name` (`Noto.sol` `initialize`, `name()`), and the hook tracker's ERC-20 `name` (`NotoTrackerERC20` constructor) | `paladin@v1.0.0:sdk/typescript/src/domains/noto.ts:62-83`; `solidity/contracts/domains/noto/Noto.sol:126-134,172-181` |
| Token symbol | Ticker | `RD`? No BI source sets a ticker for Rupiah Digital (`?`). | yes | fixed | B→L | on-ledger: Noto `symbol` and the tracker's ERC-20 `symbol` | same as above |
| Currency | Unit of account | `IDR` (Rupiah, symbol `Rp`) | yes (constant) | fixed | B | app DB | [UU 7/2011 Pasal 2(3)][uu7]; Digital Rupiah is "denominated in Rupiah" [BI CP §2][bicp] |
| Ledger unit scale | Rupiah value of 1 ledger integer unit. Noto amounts are integers. | 1 unit = Rp1 or 1 unit = 1 sen (Rp0.01) | yes | fixed (changing it re-scales every balance) | L | app DB. Noto's `decimals()` is `pure` and returns **4** for every Noto token, so it cannot be configured. | `paladin@v1.0.0:solidity/contracts/domains/noto/Noto.sol:186-188`. Business: "Satu Rupiah adalah 100 (seratus) sen" [UU 7/2011 Pasal 3(2)][uu7] |
| Interest-bearing | Whether holders earn interest | `false` | constant | fixed | B | none (template constant) | "w-Digital Rupiah would bear no interest" [BI CP §2][bicp] |
| Initial supply | Units minted at deploy | `0`. Supply comes only from RD Issuances. | constant | — | B | none | Issuance is on demand by conversion from the reserve (Giro) account, with no money creation [BI CP §2.2][bicp]; [PoC report §3][bipoc] |
| Conversion account (Mock RTGS) | Mock RTGS account that Giro funds move into on RD Issuance and out of on RD Redemption | `RD-TECH-001` (sandbox id) | yes | changeable | B | app DB / Mock RTGS config | "issued through the transfer of funds from participant's reserve account to the Digital Rupiah technical account at … BI-RTGS" [BI CP §2.2][bicp]. The PoC used an "omnibus account" [PoC report][bipoc]. |
| Maturity | — | none | n/a | — | — | — | Cash has no maturity *(inference from the CP lifecycle: issuance, transfer, redemption)* [BI CP][bicp] |

RD is the only Cash Token Product, and the sandbox keeps one active RD (#21 body). Uniqueness of the active RD is an app DB constraint, not a field.

### Cash Token preset: RD

| Field | RD value | Source |
|---|---|---|
| Token name | `Rupiah Digital` | [BI CP][bicp] ("Digital Rupiah"; Indonesian "Rupiah Digital" in the [white paper][biwp]) |
| Token symbol | sandbox choice, e.g. `RD` (`?`: no BI ticker published) | — |
| Currency | IDR | [UU 7/2011][uu7] |
| Ledger unit scale | decision needed (see §5.1) | `Noto.sol:186-188` |
| Interest-bearing | no | [BI CP §2][bicp] |
| Initial supply | 0 | [BI CP §2.2][bicp] |
| Legal basis (display) | Currency Act as amended by the P2SK Act: Rupiah is paper, coin and digital | [BI CP §2][bicp] |

## 2. Fixed Income Bond template

One row per generic parameter. "Per Series" fields are entered when a Series is created. "Per tranche/auction" fields belong to an Auction or reopening, not to the deploy, and are listed for completeness.

### 2.1 Identity and amounts

| Field | Meaning | Example | Required? | Fixed / changeable | B / L | Where stored | Source |
|---|---|---|---|---|---|---|---|
| Product | Preset | `SRBI` / `SBN` | yes | fixed | B | app DB | [glossary](../../GLOSSARY.md) |
| Series code | Official series identifier | `IDSR191127364S`, `FR0113` | yes | fixed | B→L | app DB, plus on-ledger as Noto `symbol` and BondTracker ERC-20 `symbol` *(inference: today's deploy passes `"BOND"`, `bond/src/index.ts:193-207`)* | SRBI: [BI result 20 Nov 2026][srbi20nov]; "seri" in the auction plan [PADG 20/2025 Pasal 73(3)d][padg20]. SBN: [DJPPR result 24 Nov 2026][sun24nov]; "seri dan nilai nominal" [PMK 111/2024 Pasal 13(3)a][pmk111] |
| Series name | Long name | `SRBI 12M 19-Nov-2027`, `Obligasi Negara FR0113` | yes | fixed | B→L | on-ledger Noto `name` and BondTracker `name` | `Noto.sol:126-134`; `contracts/src/BondTracker.sol:109-120` |
| ISIN | International code | `?` | no | fixed | B | app DB | `?`: no primary source read gives the ISIN. SRBI codes start with `IDSR…`, which looks ISIN-like but is unverified. |
| Settlement asset | Asset that pays price, coupon and redemption | active RD | yes | fixed | L | on-ledger `BondTrackerPublic.currencyToken` (derived, §4) | `contracts/src/BondTrackerPublic.sol:63-85`; glossary **Settlement Asset** |
| Face value per unit | Nominal of one unit, repaid at maturity | Rp1.000.000 | yes | fixed | B→L | on-ledger `BondTrackerPublic.faceValue` (uint256, in ledger units, so scaled by §1 Ledger unit scale) | SRBI: "satuan unit sebesar Rp1.000.000,00" [PADG 20/2025 Pasal 70(1)b][padg20]. SBN: "nominal per unit of Rp1 million" [DJPPR plan 24 Nov 2026][sunplan24nov]. Ledger: `BondTrackerPublic.sol:63-85`; deploy today passes `faceValue_: 1` (`bond/src/index.ts:181`) |
| Underlying asset | Asset backing the instrument | SRBI: SBN owned by BI | Product-specific | fixed | B | app DB (display) | [PADG 20/2025 Pasal 1 angka 25, Pasal 70(1)a][padg20] |

### 2.2 Dates

| Field | Meaning | Example | Required? | Fixed / changeable | B / L | Where stored | Source |
|---|---|---|---|---|---|---|---|
| Issue (settlement) date | Date the first tranche settles and the Series legally exists | 26 Nov 2026 (FR0113), 20 Nov 2026 (IDSR191127364S) | yes | fixed | B→L | on-ledger `BondTrackerPublic.issueDate` (unix seconds) *(inference: issue date = first settlement date)* | SUN issuance "ditetapkan dan berlaku pada tanggal Setelmen" [PMK 111/2024 Pasal 13(2)][pmk111]. DJPPR labels it "Tanggal setelmen/penerbitan" [result 24 Nov][sun24nov]. SRBI: "tanggal dan waktu setelmen" [PADG 20/2025 Pasal 73(3)k][padg20]. Ledger: `BondTrackerPublic.sol:63-85` |
| Maturity date | Principal due date | 15 Apr 2047, 19 Nov 2027 | yes | fixed | B→L | on-ledger `BondTrackerPublic.maturityDate`. The contract requires `maturityDate_ > issueDate_` (`BondTrackerPublic.sol:70-73`). | [PMK 111/2024 Pasal 13(3)b][pmk111]; [PADG 20/2025 Pasal 73(3)g][padg20]; [sun24nov]; [srbi20nov] |
| Tenor | Length of the instrument | 364 days; 20 years | derived | — | B | app DB (computed) | SRBI tenor is "1 minggu … 12 bulan", counted in calendar days "sejak 1 (satu) hari kalender sesudah tanggal setelmen sampai dengan tanggal jatuh waktu" [PADG 20/2025 Pasal 70(1)c][padg20] |
| Business-day calendar | Holidays used to roll record dates | Indonesian bank holidays | yes for coupon Products | changeable | B | app DB | Needed by "2 (dua) hari kerja" record-date rules [ORI026T6 memo][ori026] *(inference)*. Calendar source `?` |

### 2.3 Pricing and cash flows

| Field | Meaning | Example | Required? | Fixed / changeable | B / L | Where stored | Source |
|---|---|---|---|---|---|---|---|
| Pricing type | `discount` (no coupon, sold below par, par at maturity) or `coupon` (periodic interest) | SRBI `discount`, SBN `coupon` | yes | fixed | B | app DB | SUN is issued "dengan: a. kupon; atau b. pembayaran bunga secara diskonto" [PMK 111/2024 Pasal 5(1)-(5)][pmk111]. SRBI is "diterbitkan dan diperdagangkan dengan sistem diskonto" [PADG 20/2025 Pasal 70(1)d][padg20] |
| Discount convention | How the cash price is computed from a discount rate | true discount, 360: `cash = nominal × 360 / (360 + rate × days)` | if discount | fixed | B | app DB | [PADG 20/2025 Pasal 80(2)-(3)][padg20] |
| Coupon type | `fixed` or `floating` | `fixed` | if coupon | fixed | B | app DB | [PMK 111/2024 Pasal 6][pmk111]. SBN in this sandbox is fixed (glossary). |
| Coupon rate | Annual rate | 7.375% (FR0113) | if coupon | fixed once set. For a new Series it is set on auction day. | B | app DB. No contract field today. | Fixed "sejak penerbitan SUN sampai dengan jatuh tempo" [PMK 111/2024 Pasal 6(2), 7][pmk111]. New-series coupon "will be announced at November 24, 2026" [DJPPR plan][sunplan24nov]; result 7.37500% [sun24nov] |
| Coupon frequency | Payments per year | 2 (semi-annual); ORI: 12 | if coupon | fixed | B | app DB | "Payment of coupon of new series FR0113 is semi-annually" [DJPPR plan][sunplan24nov]; ORI026T6 "dibayar setiap bulan" [memo][ori026]; [PMK 111/2024 Pasal 13(3)e][pmk111] |
| Coupon payment dates | Anchor day/month of each payment | 15 Apr, 15 Oct | if coupon | fixed | B | app DB | [DJPPR plan][sunplan24nov]; [PMK 111/2024 Pasal 13(3)c][pmk111] |
| First coupon date | First payment; its period can be long or short | 15 Apr 2027 (long: settlement 26 Nov 2026) | if coupon | fixed | B | app DB | [DJPPR plan][sunplan24nov]. Long first coupon worked example in [ORI026T6 memo §2][ori026] |
| Last coupon date | Final payment | = maturity date | if coupon | fixed | B | derived | ORI026T6: last payment 15 Oct 2030 = maturity [memo §2][ori026]. FR: same *(inference)* |
| Day count | Basis for accrued and broken-period coupon | actual/actual | if coupon | fixed | B | app DB | ORI026T6: "actual per actual" [memo §2][ori026]. FR: `?` (only a secondary bank sheet says actual/actual). PMK requires the T&C to state "cara perhitungan pembayaran bunga" [Pasal 13(3)f][pmk111] |
| Coupon rounding | Rounding of each coupon amount | whole rupiah; ≤ Rp0.50 down, > Rp0.50 up | if coupon | fixed | B | app DB | [ORI026T6 memo §2][ori026]. FR: `?` |
| Record-date offset | Business days before a coupon or maturity date on which holders are fixed | 2 business days | if coupon (also for redemption) | fixed | B | app DB | "Tanggal Pencatatan Kepemilikan (record date): 2 (dua) hari kerja sebelum Tanggal Pembayaran Kupon atau Tanggal Jatuh Tempo" [ORI026T6 memo, definitions][ori026]. FR: `?` |
| Redemption amount | Paid per unit at maturity | par (= face value) | constant | fixed | B | none | SRBI "dilunasi … sebesar nilai nominal pada saat jatuh waktu" [PADG 20/2025 Pasal 72(3)][padg20]. Discount SUN "dilunasi pada harga par" [PMK 111/2024 Pasal 5(5)][pmk111] |
| Early redemption / buyback | Whether the issuer may redeem or buy back before maturity | SRBI: yes (BI). SBN: per T&C. | yes | fixed | B | app DB | [PADG 20/2025 Pasal 72(4)-(5)][padg20]; [PMK 111/2024 Pasal 13(3)g, 15-16][pmk111] |

### 2.4 Per tranche or auction (not deploy fields)

| Field | Meaning | Example | B / L | Where stored | Source |
|---|---|---|---|---|---|
| Issuance type | New issuance or reopening | `new` / `reopening` | B | app DB. A reopening is a tranche on the same token (`BondTracker` reopening, `contracts/src/BondTracker.sol` header). | SRBI "penerbitan kembali (reissuance)" [PADG 20/2025 Pasal 71(3)][padg20]; SUN "penerbitan seri baru … penerbitan kembali" [PMK 111/2024 Pasal 13(1)][pmk111] |
| Auction method | How winners and prices are set | SRBI: fixed-rate or variable-rate tender. SBN: multiple price, competitive and non-competitive. | B | Mock D-ETP | [PADG 20/2025 Pasal 71(2), 76][padg20]; [DJPPR plan][sunplan24nov] |
| Auction date, window | When bids are taken | 24 Nov 2026 09:00-11:00 WIB | B | Mock D-ETP | [PADG 20/2025 Pasal 73(3)b-c][padg20]; [sunplan24nov] |
| Indicative / maximum target | Amount sought | Rp30 tn; max 150% | B | Mock D-ETP | [PADG 20/2025 Pasal 73(3)i][padg20]; [sunplan24nov] |
| Minimum bid, bid multiple, allotment rounding | Bid size rules | SRBI: Rp1 bn min, Rp100 m multiples, Rp1 m pro-rata rounding. SBN: `?` | B | Mock D-ETP | [PADG 20/2025 Pasal 75(2), 76][padg20]. SBN: PMK 168/PMK.08/2019 not read (`?`) |
| Rate tick | Bid granularity | SRBI 0.01% | B | Mock D-ETP | [PADG 20/2025 Pasal 75(3)][padg20] |
| Settlement lag | Result to settlement | SRBI ≤ 1 business day (20 Nov 2026 was same day). SBN: T+2 in the 24 Nov 2026 example. | B | Mock D-ETP | [PADG 20/2025 Pasal 79(1)][padg20]; [srbi20nov]; [sunplan24nov] |
| Tranche amount | Units minted to the custodian for this tranche | awarded total | L | on-ledger: Noto `mint(to=custodian, amount)` | `bond/src/index.ts` (mint before `beginDistribution`); `BondTracker.sol:239-246` |
| `discountPrice` | Price per unit for this distribution round (integer, RD ledger units) | `PRICE` | L | on-ledger, private: `BondTracker.beginDistribution` | `contracts/src/BondTracker.sol:122-139`; `bond/src/index.ts:236`. See §5.2 |
| `minimumDenomination` | Every sale total must be a multiple of it | `1` | L | on-ledger, private: same call | `BondTracker.sol:122-139`; rule from `contracts/vendor/paladin-v1.0.0/shared/TokenDistribution.sol` `getPrice` |
| Award price / rate | Per-winner discount rate or yield, settlement amount | 6.84460% weighted average (12M SRBI) | B | Mock D-ETP → app DB | Individual results carry "nilai nominal, tingkat diskonto, nilai tunai SRBI yang dimenangkan" [PADG 20/2025 Pasal 78(2)][padg20] |

### 2.5 Fixed Income Bond presets: SRBI and SBN

| Field | SRBI | SBN (modeled on FR) | Source |
|---|---|---|---|
| Pricing type | discount | coupon | [PADG 20/2025 Pasal 70(1)d][padg20]; [PMK 111/2024 Pasal 5][pmk111] |
| Issuer (legal, display only; role → #22) | Bank Indonesia | Government of Indonesia (Minister of Finance). BI is Tokenization Operator. | [PADG 20/2025 Pasal 1 angka 25][padg20]; [DJPPR result][sun24nov] cites UU 24/2002 |
| Series code format | `IDSR` + maturity `DDMMYY` + … (e.g. `IDSR191127364S`); meaning of the suffix `?` | `FR` + 4 digits (e.g. `FR0113`) | [srbi20nov]; [sun24nov] |
| Face value per unit | Rp1.000.000 | Rp1.000.000 | [PADG 20/2025 Pasal 70(1)b][padg20]; [sunplan24nov] |
| Tenor range | 1 week to 12 months. Observed: 182, 280 and 364 days. | years. Observed: 5-38 years (FR0110 2032 … FR0105 2064). | [PADG 20/2025 Pasal 70(1)c][padg20]; [srbi20nov]; [sun24nov] |
| Discount convention | true discount, 360-day basis | n/a | [PADG 20/2025 Pasal 80(2)][padg20] |
| Coupon type / rate | n/a | fixed; set on the new-issue auction day (FR0113: 7.375%) | [PMK 111/2024 Pasal 6-7][pmk111]; [sunplan24nov]; [sun24nov] |
| Coupon frequency / dates | n/a | semi-annual, on the 15th of two fixed months (FR0113: 15 Apr, 15 Oct) | [sunplan24nov] |
| First coupon | n/a | per Series; can be long (FR0113: 15 Apr 2027) | [sunplan24nov] |
| Day count | 360 (discount formula) | actual/actual (`?` for FR; source is ORI) | [padg20]; [ori026] |
| Coupon rounding | n/a | whole rupiah (`?` for FR; source is ORI) | [ori026] |
| Record-date offset | none needed for coupons. For redemption: `?` (not in PADG 20/2025) | 2 business days (`?` for FR; source is ORI) | [ori026] |
| Redemption | par at maturity | par at maturity, plus the last coupon | [PADG 20/2025 Pasal 72(3)][padg20]; [ori026] |
| Early redemption | allowed, at BI's initiative | buyback allowed per T&C | [PADG 20/2025 Pasal 72(4)-(5)][padg20]; [PMK 111/2024 Pasal 15-16][pmk111] |
| Reopening | yes (reissuance) | yes | [PADG 20/2025 Pasal 71(3)][padg20]; [PMK 111/2024 Pasal 13(1)][pmk111] |
| Auction method | fixed-rate or variable-rate tender | multiple price, competitive + non-competitive | [PADG 20/2025 Pasal 71(2)][padg20]; [sunplan24nov] |

## 3. Fields shared by both templates

| Field | Meaning | Required? | Fixed / changeable | B / L | Where stored | Source |
|---|---|---|---|---|---|---|
| Asset Class | `Cash` or `Bond` | yes | fixed | B | app DB | glossary |
| Asset Template | `Cash Token` or `Fixed Income Bond` | yes | fixed | B | app DB | glossary |
| Product | `RD`, `SRBI`, `SBN` | yes | fixed | B | app DB | glossary |
| Token name | display and ledger name | yes | fixed | B→L | Noto `name`; tracker ERC-20 `name` | `paladin@v1.0.0:sdk/typescript/src/domains/noto.ts:62-83`; `Noto.sol:126-134` |
| Token symbol | ticker or series code | yes | fixed | B→L | Noto `symbol`; tracker ERC-20 `symbol` | same |
| Currency | IDR | yes (constant) | fixed | B | app DB | [UU 7/2011][uu7] |
| Ledger unit scale | value of 1 ledger unit, shared by RD and every DFABI price and face value | yes | fixed | L | app DB (Noto decimals fixed at 4) | `Noto.sol:186-188` |
| Description / legal basis | free text shown in the UI | no | changeable | B | app DB | — |

## 4. Fields the deploy derives (not user input)

| Field | Value | Where | Source |
|---|---|---|---|
| `notaryMode` | `"hooks"` for every template | Noto constructor | `paladin@v1.0.0:domains/noto/pkg/types/abi.go:38-45`; `bond/src/index.ts:132-146,203-215` |
| `options.hooks.publicAddress` | the Pente group's base-ledger address; it also becomes the Noto on-chain notary | Noto constructor | `paladin@v1.0.0:domains/noto/pkg/types/config.go:107-112`; `noto.go:641-645` |
| `options.hooks.privateGroup` `{salt, members}` | copied from the group just created | Noto constructor | `config.go:114-117`; `bond/src/index.ts:140-144` |
| `options.hooks.privateAddress` | address of the tracker or `BondTracker` inside the group | Noto constructor | `config.go:110` |
| `implementation` | blank (factory default) | Noto constructor | `abi.go:43` |
| Pente group config | `evmVersion: "shanghai"` (repo constant); `externalCallsEnabled: true` (required for hooks; the default is false); `endorsementType` `group_scoped_identities` (the only supported type) | `pgroup_createGroup` | `bond/src/index.ts:115-121,159-165`; `paladin@v1.0.0:domains/pente/src/main/java/io/kaleido/paladin/pente/domain/PenteDomain.java:102-108,695-704`; `sdk/typescript/src/domains/pente.ts:37-47,93-111` |
| Group salt | random when not given `?` (not traced in Pente code) | Pente | `pente.ts:37-47` (`salt?` optional) |
| Noto deploy signer | random `noto.deploy.<uuid>` key | Noto domain | `paladin@v1.0.0:domains/noto/internal/noto/noto.go:652-655` |
| Noto `decimals` | 4 (pure) | Noto contract | `Noto.sol:186-188` |
| Tracker ERC-20 `decimals` | 18 (OpenZeppelin ERC20 default; the trackers do not override it) *(inference from the OZ default; mirror only)* | tracker | `contracts/vendor/paladin-v1.0.0/private/NotoTrackerERC20.sol:34` |
| `BondTrackerPublic.owner` | the issuer+custodian group address | public tracker constructor | `bond/src/index.ts:170-183` |
| `BondTrackerPublic.currencyToken` | the active RD Noto address | public tracker constructor | same |
| `BondTracker.publicTracker` | the `BondTrackerPublic` address | private tracker constructor | `BondTracker.sol:109-120` |
| `InvestorList` address | created by the `BondTracker` constructor | private | `BondTracker.sol:119` |
| Initial status | `INITIALIZED`; `trancheCount` 0 | both trackers | `BondTrackerPublic.sol:63-85`; `BondTracker.sol:115` |
| Restricted atom factory | one per deployment, reused by every Series | public | `bond/src/index.ts` (`newAtomFactory`) |
| Gateway policy entry | new contract and group addresses written to `bundles/bi/bi/config/data.json`, then BI republishes the bundle | OPA | `ui/server/src/cli/bootstrap-noto.ts` (last lines) |
| Tenor (days) | from settlement and maturity dates | app DB | [PADG 20/2025 Pasal 70(1)c][padg20] |
| Coupon schedule rows | from frequency, payment dates, first coupon date, maturity date and the calendar | app DB | §2.3 *(inference)* |

## 5. Findings that constrain the form

1. **Ledger unit scale is a sandbox decision.** Noto `decimals()` returns 4 for every token and cannot be configured (`Noto.sol:186-188`). Rupiah has 100 sen ([UU 7/2011 Pasal 3(2)][uu7]). `faceValue`, `discountPrice` and RD amounts are all integers in the same unit. With 1 unit = Rp1, a true-discount price (SRBI) or a broken-period coupon must be rounded to whole rupiah. ORI coupons are already paid in whole rupiah ([ORI026T6 memo][ori026]). 1 unit = 1 sen avoids that rounding. Recommendation *(inference)*: 1 unit = Rp1, matching the DJPPR whole-rupiah rule, recorded in an ADR. The UI then ignores Noto's decimals = 4.
2. **One price per round versus one price per winner.** `BondTracker.beginDistribution(discountPrice, minimumDenomination)` stores one integer price for the whole round (`BondTracker.sol:122-139`), and `onPrepareUnlock` checks sales against it. SBN auctions use multiple price ([DJPPR plan][sunplan24nov]). SRBI individual results carry each winner's own rate and cash value ([PADG 20/2025 Pasal 78(2)][padg20]). Under a variable-rate tender, winners below the stop-out rate win in full ([PADG 20/2025 Pasal 76(2)][padg20]). A per-Award price therefore needs a contract change or an off-ledger price check *(inference)*.
3. **Coupon rate after deploy.** A new SBN Series gets its coupon on auction day ([DJPPR plan][sunplan24nov]). Either the form deploys the Series after the Auction result, or the coupon rate is a set-once field. No contract holds coupon terms today (prior research §3). The coupon rate may live only in the app DB.
4. **Only five business fields reach the ledger, and all are fixed:** name, symbol, issue date, maturity date and face value. Nothing in the contracts supports amending terms (`BondTrackerPublic.sol` has no setter). Upstream likewise has no coupon, maturity or redemption logic (prior research §3).

## 6. Handed to #22 (roles and policy), not researched further here

Found while reading. Listed so #22 does not repeat the work:
- **Minting gate today.** Cash: `NotoTrackerERC20.onMint` is `onlyNotary(sender)`, and `_notary = msg.sender` at tracker deploy (`contracts/vendor/paladin-v1.0.0/private/NotoTrackerERC20.sol:34-36,110-116`). Bond: `BondTracker.onMint` is `onlyIssuer(sender)` with `to == _custodian`, and `_issuer = msg.sender` (`BondTracker.sol:109-120,239-246`). The Minting Wallet is therefore whoever deploys the tracker, fixed at deploy.
- **Noto notary** has no setter (`Noto.sol`: only `initialize`, plus a notary-gated UUPS upgrade).
- **Whitelist.** `InvestorList` is owned by the custodian, can be changed with `addInvestor`/`removeInvestor`, and checks only `to` (`paladin@v1.0.0:solidity/contracts/private/InvestorList.sol:18-61`). SRBI auction participants are "BUK yang telah dapat mengikuti Operasi Moneter Konvensional" ([PADG 20/2025 Pasal 1 angka 16, 74][padg20]). SRBI may be held by residents and non-residents on the secondary market ([Pasal 70(1)f][padg20]).
- **RD limits.** The Proyek Garuda PoC built six BI-set limits (total circulation, per-issuance per participant, per-redemption per participant, inter-participant transfer, maximum and minimum participant balance) and two participant-set limits (maximum and minimum balance, which trigger auto-redemption and auto-issuance). The report says BI "has not yet committed to implementing this feature" ([PoC report][bipoc]). Conversion "could occur 24/7 or during designated operating hours" ([BI CP §3.1.2][bicp]).
- **Transferability.** SRBI is negotiable (outright, repo, lending, collateral), but not while it is pledged ([PADG 20/2025 Pasal 70(1)g, 72(2)][padg20]). SBN transfer rules are part of the T&C ([PMK 111/2024 Pasal 13(3)h][pmk111]).

## Open points (`?`)

- FR-specific day count, coupon rounding and record-date offset. The values above come from DJPPR's ORI026T6 memorandum. An FR memorandum or PMK 168/PMK.08/2019 would confirm them.
- SBN minimum bid and multiples (PMK 168/PMK.08/2019 not read).
- ISINs and the meaning of the SRBI series-code suffix.
- Record date for SRBI redemption (BI-SSSS rules not read).
- Pente group salt default.
- RD ticker: BI has published none.

PADG 34/2026 (22 Oct 2026), which amends PADG 20/2025, contains no mention of SRBI. I checked its full text by string search. The SRBI articles cited (Pasal 69-81) are therefore taken as unchanged.

## Sources

Primary, business:
- [padg20]: https://www.bi.go.id/id/publikasi/peraturan/Documents/PADG_202025.pdf (PADG No. 20 Tahun 2025 tentang Operasi Moneter Rupiah, set 20 Oct 2025; SRBI at Pasal 1 angka 25, 69-81)
- PADG No. 34 Tahun 2026 (amends PADG 20/2025, no SRBI changes): https://www.bi.go.id/id/publikasi/peraturan/Documents/PADG-342026.pdf
- [srbi20nov]: https://www.bi.go.id/id/publikasi/lelang/operasi-moneter/Pages/Hasil-Lelang-SRBI-20-November-2026.aspx
- [pmk111]: https://jdih.kemenkeu.go.id/download/f57e9d48-a279-4fa8-a018-28c14f5ce0a4/2024pmkeuangan111.pdf (PMK No. 111 Tahun 2024 tentang Pengelolaan Surat Utang Negara, set 19 Dec 2024)
- [sunplan24nov]: https://djppr.kemenkeu.go.id/en/governmentdebtsecuritiesauctionplanontuesday,november24,2026
- [sun24nov]: https://djppr.kemenkeu.go.id/hasillelangsuratutangnegarapadahariselasa,tanggal24november2026
- [ori026]: https://api-djppr.kemenkeu.go.id/web/api/v1/media/588BB7C9-649C-4389-8A1C-00BDE286A4AA (Memorandum Informasi ORI026T6, 30 Sep 2024)
- [bicp]: https://www.bi.go.id/en/rupiah/digital-rupiah/Documents/Consultative-Paper-Rupiah-Digital-BI.pdf (Wholesale Digital Rupiah Cash Ledger consultative paper)
- [biwp]: https://www.bi.go.id/id/rupiah/digital-rupiah/Documents/White_Paper_CBDC-2022.pdf
- [bipoc]: https://www.bi.go.id/en/rupiah/digital-rupiah/Documents/Laporan_POC_Proyek_Garuda_EN.pdf
- [uu7]: https://peraturan.bpk.go.id/Details/39182/uu-no-7-tahun-2011 (UU No. 7 Tahun 2011 tentang Mata Uang. The Pasal 2(3) and 3(2) wording was read from the id.wikisource transcription.)

Primary, ledger (upstream `v1.0.0`): `sdk/typescript/src/domains/noto.ts`, `pente.ts`; `domains/noto/pkg/types/abi.go`, `config.go`; `domains/noto/internal/noto/noto.go`; `solidity/contracts/domains/noto/Noto.sol`; `solidity/contracts/shared/BondTrackerPublic.sol`; `solidity/contracts/private/BondTracker.sol`, `InvestorList.sol`; `domains/pente/.../PenteDomain.java`. Base URL: https://github.com/LFDT-Paladin/paladin/blob/v1.0.0/

Repo (`Rupiah-Digital-Eksplorasi` at `ed4122a`): `platforms/besu-paladin/noto-pente/contracts/src/BondTracker.sol`, `BondTrackerPublic.sol`, `contracts/vendor/paladin-v1.0.0/`, `bond/src/index.ts`, `bond/src/lib/issue.ts`; `ui/server/src/cli/bootstrap-noto.ts`. Prior note: [2026-12-17-rd-dfabi-sandbox-v2-research.md](2026-12-17-rd-dfabi-sandbox-v2-research.md).

[padg20]: https://www.bi.go.id/id/publikasi/peraturan/Documents/PADG_202025.pdf
[srbi20nov]: https://www.bi.go.id/id/publikasi/lelang/operasi-moneter/Pages/Hasil-Lelang-SRBI-20-November-2026.aspx
[pmk111]: https://jdih.kemenkeu.go.id/download/f57e9d48-a279-4fa8-a018-28c14f5ce0a4/2024pmkeuangan111.pdf
[sunplan24nov]: https://djppr.kemenkeu.go.id/en/governmentdebtsecuritiesauctionplanontuesday,november24,2026
[sun24nov]: https://djppr.kemenkeu.go.id/hasillelangsuratutangnegarapadahariselasa,tanggal24november2026
[ori026]: https://api-djppr.kemenkeu.go.id/web/api/v1/media/588BB7C9-649C-4389-8A1C-00BDE286A4AA
[bicp]: https://www.bi.go.id/en/rupiah/digital-rupiah/Documents/Consultative-Paper-Rupiah-Digital-BI.pdf
[biwp]: https://www.bi.go.id/id/rupiah/digital-rupiah/Documents/White_Paper_CBDC-2022.pdf
[bipoc]: https://www.bi.go.id/en/rupiah/digital-rupiah/Documents/Laporan_POC_Proyek_Garuda_EN.pdf
[uu7]: https://peraturan.bpk.go.id/Details/39182/uu-no-7-tahun-2011
