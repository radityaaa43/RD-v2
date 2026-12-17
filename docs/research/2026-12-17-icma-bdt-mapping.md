# Fixed Income Bond fields mapped to the ICMA Bond Data Taxonomy

Date: 2026-12-17. Tickets: [#25](https://github.com/radityaaa43/RD-v2/issues/25) (mapping), [#26](https://github.com/radityaaa43/RD-v2/issues/26) (check against ICMA's v2.1 pack). Input: the #21 field tables (`docs/research/2026-12-17-asset-config-fields.md` on branch `research/asset-config-fields`). Status: research input for the Fixed Income Bond template. Nothing here was run against the cluster.

## Answer

**Every row is now checked against ICMA's own BDT v2.1 pack and marked 2.1.** The pack is `ICMA-Bond-Data-Taxonomy-v2.1-2026-08-12.zip` [PACK]. It holds three XSDs (`xs:schema version="2.1.0"`), the Reference Sheet 2.1 (12082026), User Guide 2.1 and 13 XML examples. The first draft (#25) used a third-party copy of the v2.0.0 XSDs [MIRROR]. The v2.1 diff against that copy is small and adds only optional elements (§5). Every element path in the tables still exists in v2.1, with the same type and cardinality. Rows changed in content:
- **§1:** face value (`AmountType` `TOKEN`), issue date (`ExecutionTime`) and issuance type (`Tap`).
- **§2:** `DocumentInformation` (`BDTVersion` `2.1.0`), issuance type (`Tap`) and party roles (`PartyType` `FINANCIAL_INSTITUTION`).
- **§4:** `DLTPlatform/Type` and `Operator` (required per the User Guide), plus upper-case `TokenType`.

All other rows only had their version marker, line citations and (for coupon rounding) the searched path count updated.

What the v2.1 pack shows:
- **Almost every term-sheet field is optional.** Only `DocumentInformation` (`BDTVersion`, `DocumentDate`, `DocumentStatus`, one `DocumentContacts/Name`) is required in every document. Inside an element that is present, a few children are required: `Product/Maturity` (1..1, `XSD:L770`), `Amount/Value` and `Amount/AmountType` (`XSD:L1981`), and `RecordDate/ReferenceDateDescription` and `NumberOfDays` (`XSD:L2011`). "Mandatory" in the table means XSD `minOccurs`. **The Reference Sheet adds no mandatory flags.** Its only flag columns are `minOccurs` and `maxOccurs`. All 855 rows match the XSD exactly (script check). One exception is in the User Guide: its DLT table (§7) marks `DLTPlatform/Type` and `Operator` as "R" (required), but both are `minOccurs="0"` in the XSD (§4).
- **No on-chain or off-chain custody element exists in v2.1** (§4). The FAQ's custody sentence still has no element of its own.
- **The template's core fields all have a BDT home:** pricing type, face value, currency, issue and settlement date, maturity, coupon rate, frequency, payable dates, first and last coupon (with long or short stub), day count, business-day rule and calendar, record-date offset, redemption at par, auction flag, reopening.
- **Pricing type and coupon type collapse into one BDT code:** `InterestType` = `ZERO_COUPON` for SRBI, `FIXED` for SBN (`ENUM:L656`).
- **BDT cannot express these, so they stay sandbox extensions:** the true-discount formula, coupon rounding, business days in the record-date offset, auction mechanics, per-winner prices, ledger unit scale and token symbol.
- **The SRBI series code is not an ISIN.** `IDSR191127364S` is 14 characters. The BDT ISIN type requires 12 (`TR:L60`). This settles one open `?` from #21.
- **Noto + Pente fits only roughly into the DLT block.** `DLTPlatform/SmartContract` can list the Noto token, `BondTrackerPublic`, the Pente group and the atom factory by base-ledger address. BDT has no field for a privacy group, a contract address inside a group, a notary, or token decimals.

Conventions. `IDG` = `/Document/ICMABondDataTaxonomy/IssuanceDataGroup`. `XSD:Lnnn`, `ENUM:Lnnn` and `TR:Lnnn` are line numbers in ICMA's v2.1 `icma-bond-data-taxonomy.xsd`, `-enums.xsd` and `-type-restrictions.xsd` [PACK]. They were renumbered from the [MIRROR] lines of the first draft by line alignment. Every cited line is unchanged text between the two versions. "Ver" = the BDT version a row was checked against. "opt" = `minOccurs="0"`. "req-in-parent" = required once its parent is present. Inference is marked *(inference)*. Unverified points are marked `?`. Preset examples: SRBI = `IDSR191127364S` (settled 20 Nov 2026, matures 19 Nov 2027). SBN = `FR0113` (settled 26 Nov 2026, matures 15 Apr 2047). Both come from #21.

## 1. Mapping table: template field → BDT

### 1.1 Identity and amounts

| Template field (#21) | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Product (preset) | none. Nearest: `IDG/Product/ProductClassification` (custom extension XSD; `ClassificationDetails/Provider` req-in-parent) | `BDTExtensionDetails` | opt | `SRBI` via sandbox extension | `SBN` via sandbox extension | 2.1 | `XSD:L833`, `L1953`, `L2994` *(inference: use the extension hook)* |
| Series code | `IDG/Product/SecurityShortName` and `IDG/Product/SecurityIdentifierList/SecurityIdentifier/OtherIdentifier/{Identifier, OtherIdentifierSchema}` | string | opt | `IDSR191127364S`; schema `BI SRBI series code` | `FR0113`; schema `DJPPR series code` | 2.1 | `XSD:L673`, `L1090`, `L3082`. BDT's `SeriesIdentifier` is for "a note under a programme with multiple series" (`XSD:L1064`), not this case *(inference)* |
| Series name | `IDG/Product/SecurityLongName` | string | opt | `SRBI 12M 19-Nov-2027` | `Obligasi Negara FR0113` | 2.1 | `XSD:L680` |
| ISIN | `IDG/Product/SecurityIdentifierList/SecurityIdentifier/ISIN` | `ISINOct2015Identifier`, pattern `[A-Z]{2}[A-Z0-9]{9}[0-9]` | opt | `?`. The series code is not an ISIN: 14 characters against the 12 the pattern needs. | `?` | 2.1 | `XSD:L985`; `TR:L60` |
| Settlement asset (active RD) | currency in `IDG/Issuance/SettlementCurrency` and `PaymentCurrency`. Token in `IDG/Issuance/DLTPlatform/SmartContract` (RD Noto entry, see §4). Role `CASH_TOKEN_MANAGER` in `IDG/PartyGroup/Party/PartyRole/PartyRoleType`. | ISO 4217; free text; enum | opt | `IDR`; RD Noto address; BI | same | 2.1 | `XSD:L361`, `L368`, `L1818`; `ENUM:L21` *(inference: BDT has no "settlement token" link)* |
| Currency | `IDG/Issuance/SpecifiedCurrency` | `ISOCurrencyCode` `[A-Z]{3}` | opt | `IDR` | `IDR` | 2.1 | `XSD:L354`; `TR:L36` |
| Face value per unit | `IDG/Issuance/SpecifiedDenomination/{Value, AmountType, Currency}`, plus `IDG/Issuance/CalculationAmount` for coupon and redemption calculations | decimal; `AmountType` ∈ {NOMINAL, MONEY, UNIT, PERCENT, TOKEN}. **Changed in v2.1:** `TOKEN` is new. | opt (`Value`, `AmountType` req-in-parent) | `1000000` NOMINAL IDR | `1000000` NOMINAL IDR | 2.1 | `XSD:L277`, `L305`, `L1981`; `ENUM:L1609`. Definition: "the unit value, par or face value of each bond". `TOKEN` would state a denomination in tokens (the pack's `dlt-example1` uses `SpecifiedDenomination` `100` TOKEN). Keep NOMINAL IDR: the term sheet is in rupiah, and BDT still has no field for the token-to-rupiah scale (Noto `decimals`) *(inference)*. |
| Underlying asset | `IDG/Product/UnderlyingProducts` (a nested `Product`, 0..n) | `Product` | opt | SBN held by BI (identifier `?`) | n/a | 2.1 | `XSD:L865` |

### 1.2 Dates

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Issue (settlement) date | `IDG/Issuance/IssueDate` and `IDG/Issuance/SettlementDate`; new in v2.1: `IDG/Issuance/ExecutionTime` | `ISODate`; `ExecutionTime` is `ISOTime` (`xs:time` with time zone, e.g. `09:12:33+01:00`) | opt | `2026-11-20` (both); `ExecutionTime` = Noto mint time, `?` | `2026-11-26` (both); same | 2.1 | `XSD:L382`, `L396`, `L389`; `TR:L29`. BDT separates the legal issue date from the delivery date. Indonesian SUN and SRBI exist from the settlement date (#21 §2.2), so both carry the same value *(inference)*. **Changed in v2.1:** `ExecutionTime` is "time and timezone when the note legally comes into existence in cases where time is required as in the issuance of a token". It can carry the mint block time in `+07:00` *(inference)*. |
| Maturity date | `IDG/Product/Maturity/{MaturityType, MaturityDate}` | `MaturityType` ∈ {FIXED, PERPETUAL, EXTENDIBLE}; `ISODate` | **`Maturity` req-in-parent (1..1)**; children opt | FIXED, `2027-11-19` | FIXED, `2047-04-15` | 2.1 | `XSD:L770`, `L2022`; `ENUM:L1666` |
| Tenor | none (derived) | — | — | 364 days | 20 years | 2.1 | No tenor element in `Product` or `Issuance` (XSD read in full) |
| Business-day calendar | `IDG/Product/BusinessDayCenter/{SettlementSystemCalendar \| CityCalendar}` | `SystemIdentifier` or string | opt | `?` (for example `CityCalendar=JKT` or the BI-SSSS calendar) | `?` | 2.1 | `XSD:L812`, `L2768` |
| (business-day rule, not in #21) | `IDG/Product/BusinessDayConvention/{BusinessDayAdjustment, InterestCalculationAdjustment}` | {FOLLOWING, PRECEDING, MODIFIED_FOLLOWING}; {UNADJUSTED, ADJUSTED} | opt | FOLLOWING, UNADJUSTED (a maturity on a holiday moves to the next business day with no extra discount) | `?` | 2.1 | `XSD:L805`; `ENUM:L1023`, `L1049`; SRBI rule from #22 note, citing PADG 20/2025 Pasal 82(5) |

### 1.3 Pricing and cash flows

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Pricing type | `IDG/Product/InterestPayment/InterestType` | {FIXED, FLOATING, ZERO_COUPON, INDEX_LINKED_INTEREST, RESET, VARIABLE, PAYMENT_IN_KIND} | opt | `ZERO_COUPON` | `FIXED` | 2.1 | `XSD:L1340`; `ENUM:L656` |
| Discount convention | partly: `IDG/Product/InterestPayment/ZeroCoupon/DayCountFraction` | `DayCountFraction` enum | opt | `ACT/360` *(inference: PADG uses calendar days on a 360 basis)*. The true-discount formula itself is **not representable**, so it is an extension. | n/a | 2.1 | `XSD:L1759`; `ENUM:L702` |
| Coupon type | same element as pricing type (`InterestType`) | as above | opt | n/a | `FIXED` | 2.1 | `ENUM:L656` |
| Coupon rate | `IDG/Product/InterestPayment/FixedRatePayment/InterestRate` | decimal in percent (`1.0` = 1 %, *inference from the example file*) | opt | n/a | `7.375` | 2.1 | `XSD:L1627`; [MIRROR] example XML `<InterestRate>1.0</InterestRate>` |
| Coupon frequency | `…/FixedRatePayment/InterestPayments/InterestPaymentFrequency` | {ANNUALLY, SEMIANNUALLY, QUARTERLY, MONTHLY, BIANNUALLY, BIMONTHLY, WEEKLY, FORTNIGHTLY, ADHOC, ATMATURITY, NONE} ∪ Other | opt | omit (`ZeroCoupon` branch) | `SEMIANNUALLY` | 2.1 | `XSD:L1534`; `ENUM:L1069` (`InterestPaymentFrequencyList`) |
| Coupon payment dates | `…/InterestPayments/PayableDate/{Day, Month}` (0..n); optional full list in `ScheduledPaymentDates` | integers | opt | n/a | `{15,4}`, `{15,10}` | 2.1 | `XSD:L1541`, `L1605` |
| First coupon date | `…/InterestPayments/FirstPayment/{PaymentDate, BrokenDateProvision/BrokenDateType, Amount}` | `ISODate`; {LONG, SHORT} | opt | n/a | `2027-04-15`, `LONG` | 2.1 | `XSD:L1548`, `L1588`, `L2912`; `ENUM` `BrokenDateType` |
| Last coupon date | `…/InterestPayments/LastPayment/PaymentDate` | `ISODate` | opt | n/a | `2047-04-15` | 2.1 | `XSD:L1555` |
| (accrual start, not in #21) | `…/FixedRatePayment/InterestCommencementDate` | `ISODate` | opt | n/a | `2026-11-26` *(inference: accrual starts at settlement)* `?` | 2.1 | `XSD:L1639` |
| Day count | `…/FixedRatePayment/DayCountFraction` (also `Product/DayCountFraction`) | {ICMA_ACT/ACT, ISDA_ACT/ACT, ACT/ACT, ACT/360, ACT/365, 30/360, …} | opt | `ACT/360` (on `ZeroCoupon`) | `ACT/ACT` variant `?`: DJPPR says "actual per actual" (ORI memo) and does not say ICMA or ISDA | 2.1 | `XSD:L1645`, `L798`; `ENUM:L702` |
| Coupon rounding | **none** | — | — | n/a | whole rupiah (ORI rule, `?` for FR) | 2.1 | No rounding element in the XSD (searched all 1,188 v2.1 element paths) |
| Record-date offset | `IDG/Issuance/RecordDate/{ReferenceDateDescription, NumberOfDays}` | string; integer | opt (both children req-in-parent) | `?` (not in PADG 20/2025) | `Coupon Payment Date or Maturity Date`, `2` | 2.1 | `XSD:L637`, `L2011`. BDT: "number of days prior to payment date to determine holders of record". **Business-day versus calendar-day is not coded**: write it in the description text. |
| Redemption amount | `IDG/Issuance/Redemption/{RedemptionType, FinalRedemptionPercentage, FinalRedemptionDate}` | {MATURITY, ISSUER_CALL, INVESTOR_PUT, …}; decimal; date | opt | MATURITY, `100`, `2027-11-19` | MATURITY, `100`, `2047-04-15` | 2.1 | `XSD:L625`, `L2049`, `L2063`, `L2126`; `ENUM:L1688` |
| Early redemption / buyback | `IDG/Product/Optionality` (0..3) and/or extra `Redemption` with `RedemptionType` | {CALL, PUT, CHANGE_OF_CONTROL_PUT_EVENT, NOT_APPLICABLE} | opt | `NOT_APPLICABLE` in the sandbox (out of scope per #22). Legal SRBI early redemption as `ISSUER_CALL` `?` | `NOT_APPLICABLE` (a buyback is not a call) *(inference)* | 2.1 | `XSD:L819`; `ENUM:L739`, `L1688` |

### 1.4 Per tranche or auction (not deploy fields)

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI | SBN | Ver | Source |
|---|---|---|---|---|---|---|---|
| Issuance type | `IDG/Issuance/IssuanceType`, `IDG/Issuance/Tap` (new in v2.1), `IDG/Issuance/ReOpen`, `IDG/Issuance/Fungible/{IsFungible, ImmediatelyFungible, FungibleIdentifier}` | {PROGRAMME, GLOBAL_NOTE, STANDALONE, PROGRAMME_NOTE, TAP, SERIES, TRANCHE, CLASS}; boolean | opt | `STANDALONE`; reissuance → `Tap=true` + `ReOpen=true` + `Fungible` naming the parent series | same | 2.1 | `XSD:L215`, `L258`, `L251`, `L265`, `L2794`; `ENUM:L392`. **Changed in v2.1:** `Tap` is "an issue of additional fungible notes having the same terms and conditions as existing notes except for their issue date and issue price". That is exactly a reopening. The pack's TAP example sets `<Issuance><Tap>true</Tap></Issuance>` and leaves `IssuanceType` unset. The `IssuanceType` code `TAP` still exists. |
| Auction method | `IDG/Issuance/MethodOfDistribution/Auction` (an `xs:choice` with `DistributionMethod`, `PrivatePlacement`, `Confidential`) | boolean | opt | `true`; fixed-rate or variable-rate tender → extension | `true`; multiple price → extension | 2.1 | `XSD:L553`, `L2494`, `L2513` |
| Auction date | `IDG/Issuance/PricingDate` | `ISODate` | opt | `2026-11-20` | `2026-11-24` | 2.1 | `XSD:L375` ("the date the transaction is priced") *(inference)* |
| Auction window | none | — | — | extension | extension | 2.1 | — |
| Indicative / maximum target | `IDG/Issuance/MaximumAmount` (nearest) | `Amount` | opt | `?` | e.g. `30000000000000` IDR target; maximum 150 % → extension | 2.1 | `XSD:L340` *(inference: semantics differ)* |
| Tranche amount | `IDG/Product/AggregateNominalAmount`, `OutstandingAmountBeforeIncrease` / `AfterIncrease`; `IDG/Issuance/TotalAggregateAmount` | `Amount` | opt | awarded total | awarded total | 2.1 | `XSD:L749`, `L319` |
| Tranche as a sub-issue | `IDG/SeriesTrancheClass/Tranche/{TrancheIdentifier, TrancheAmount, IssuanceDataGroup}` (choice with `Series`, `Class`) | — | opt | optional | optional | 2.1 | `XSD:L1827`, `L1839`, `L1878`; [FAQ] §9.2 |
| `discountPrice` (per round) | `IDG/Issuance/IssuePrice/{Value, PriceType}`; for discount products also `…/ZeroCoupon/ReferencePrice` or `Yield/Discount` | decimal; {PERCENT, ABSOLUTE, SPREAD, BASIS_POINT} | opt | weighted-average rate, e.g. `6.84460` (rate) | price `?` | 2.1 | `XSD:L417`, `L1757`, `L1758`; `ENUM:L1618` |
| `minimumDenomination` (sale multiple) | `IDG/Issuance/IntegralMultiples` (closest); `MinimumDenomination` is the minimum purchase | `Amount` | opt | `?` | `?` | 2.1 | `XSD:L298`, `L284`. The ledger rule "every sale total is a multiple" is closer to `IntegralMultiples` *(inference)* |
| Minimum bid, bid multiple, rate tick, allotment rounding | none | — | — | extension | extension | 2.1 | — |
| Settlement lag | none (derive from `PricingDate` and `SettlementDate`) | — | — | ≤ T+1 | T+2 | 2.1 | — |
| Per-winner award price / rate | none (allocation level) | — | — | extension | extension | 2.1 | — |

## 2. BDT elements worth adding to the template

All are optional in v2.1. Each costs one form field or one constant per Product.

| BDT element | Why | Suggested value |
|---|---|---|
| `DocumentInformation/{BDTVersion, DocumentDate, DocumentStatus, DocumentContacts/Name}` | Required to emit any valid BDT document (`XSD:L3125`) | `BDTVersion` `2.1.0`. The `Version` type has pattern `[0-9].[0-9].[0-9]` (`ENUM:L1750`), so the User Guide's sample value `2.1` would not validate. All 13 pack examples still say `2.0.0`. `DocumentStatus` ∈ {PENDING, ISSUED, WITHDRAWN} (`ENUM:L1789`) |
| `Product/DLTBondIndicator` | Marks the bond as DLT-native (`XSD:L845`) | `true` |
| `Product/BusinessDayConvention` | The record-date and maturity roll rule is in force law (SRBI) | see §1.2 |
| `Product/BusinessDayCenter` | Holiday source, already a #21 field without a format | sandbox calendar id |
| `FixedRatePayment/InterestCommencementDate` | Accrual start for the long first coupon | settlement date `?` |
| `Issuance/PaymentCurrency`, `SettlementCurrency` | Pins IDR for coupon and DvP | `IDR` |
| `Issuance/Redemption` | Makes "par at maturity" explicit | MATURITY, 100 |
| `Issuance/GoverningLaw/CountryCode` | Term-sheet basic | `ID` *(inference)* |
| `Issuance/MethodOfDistribution/Auction`, `Issuance/PricingDate` | Both products are auctioned | `true`; auction date |
| `Issuance/IssuanceType`, `Tap`, `ReOpen` | Reopening is a real flow (SRBI reissuance, SBN reopening) | `STANDALONE`; a reopening adds `Tap=true` and `ReOpen=true` (see §1.4) |
| `Product/SecurityIdentifierList/SecurityIdentifier/{ISIN, DTI}` | Identifier slots: ISIN for real series, DTI if one is ever assigned | `?` |
| `Product/InitialFormOfNote/{PhysicalFormOfNote, LegalTitleFormOfNote}` | Form of the security | `DEMATERIALISED`; `BOOK_ENTRY` or `REGISTERED` `?` (`ENUM:L586`, `L618`) |
| `Product/UnderlyingProducts` | SRBI is backed by SBN | SBN reference |
| `Issuance/IssuanceDocumentation/DocumentDetail` | Links to PADG 20/2025, PMK 111/2024, auction memo | URLs |
| `PartyGroup/Party` (roles) | ISSUER, TOKENISATION_MANAGER, PLATFORM_OPERATOR, CALCULATION_AGENT, PAYING_AGENT, CASH_TOKEN_MANAGER exist in `PartyRoleType` (`ENUM:L21`). **Owned by #22.** | SRBI: BI = ISSUER. SBN: Republic of Indonesia = ISSUER (`PartyType` SOVEREIGN, `ENUM:L290`), BI = TOKENISATION_MANAGER. BI's `PartyType` has no "central bank" code `?`. **Changed in v2.1:** `FINANCIALINSTITUTION` was renamed to `FINANCIAL_INSTITUTION`, so a v2.0 document that uses the old code fails v2.1 validation. That code and `NATIONAL` are the nearest fits for BI. |

Skipped as not relevant here: Listing, SellingRestrictions (#22), Tax, Fee, Proceeds, ESGLabel, MREL, FloatingRatePayment, ForeignExchangeRateProvision.

## 3. Sandbox extensions not in BDT

Keep these outside the BDT namespace, for example in a `ProductClassification` extension with `Provider = RD-v2 sandbox` (`XSD:L833`, `L1953`) *(inference)*:

- Product, Asset Class and Asset Template (glossary terms)
- Discount formula: true discount, `cash = nominal × 360 / (360 + rate × days)` (only the day count fits BDT)
- Coupon rounding rule (whole rupiah)
- Record-date offset unit (business days). BDT holds only `NumberOfDays` plus free text.
- Record-date transfer window behaviour (#22)
- Auction rules: tender type (fixed-rate, variable-rate, multiple price), window, minimum bid, bid multiple, rate tick, allotment rounding, maximum-over-target, settlement lag
- Per-winner award price or rate. Constraint from #21 §5.2: one price per round on the ledger.
- Coupon rate "set on auction day" timing for a new SBN Series (#21 §5.3)
- Ledger unit scale and Noto `decimals` = 4 (#21 §5.1)
- Token symbol (Noto `symbol`). Shown in `SecurityShortName`, but BDT has no ticker field for the issued note.
- Noto and Pente deployment config: `notaryMode`, hooks addresses, group salt and members, `externalCallsEnabled`, endorsement type (#21 §4)
- Minting Wallet, notary, whitelist and limits (#22)

## 4. BDT DLT elements versus the Noto + Pente deployment

BDT DLT coverage (no change from v2.0 to v2.1): `Product/DLTBondIndicator` and one or more `Issuance/DLTPlatform` blocks. Each block has `Type`, `Accessibility`, `Role`, `Operator` (party + `Decentralised`), `Name`, `Fee`, `Identifier` {MIC, LEI, DTI, BlockChainAddress, Custom} and 0..n `SmartContract`. A `SmartContract` holds `SmartContractName`, `SmartContractDescription`, `SmartContractType`, `SmartContractAddress`, `SmartContractPublicKey` and 0..n `Token` {TokenType, TokenTechnicalReference, TokenTechnicalReferenceIdentifier} (`XSD:L1768`-`L1818`, `L2924`, `L2970`). Every child is `minOccurs="0"`. The User Guide's DLT table (§7) marks `Type` and `Operator` as "R" (required), so fill both even though the XSD does not enforce them. Inside `Operator/Operator`, `PartyName` and `PartyRole` are req-in-parent.

**On-chain versus off-chain custody: v2.1 has no such element.** I searched the three XSDs, the Reference Sheet, the User Guide and all 13 examples for on-chain, off-chain, custody, safekeeping and wallet. The hits are these:
- `Product/SafeKeepingStructure` (`XSD:L721`, `ENUM:L1740`). It exists since v2.0, and its codes are Eurosystem structures: CLASSIC_GLOBAL_NOTE, NEW_GLOBAL_NOTE, NEW_SAFEKEEPING_STRUCTURE_PHYSICAL or `_ELECTRONIC`, RESTRICTED, UNRESTRICTED. This is not an on-chain or off-chain flag.
- The `PartyRoleType` code CUSTODIAN.
- The User Guide's `DLTPlatform/Role` text: "Typical roles performed by a DLT platform include registrar, account keeper, custodian and settlement agent".
- The v2.0 change sheet, which defines `SmartContractAddress` as "Onchain contract address".

So the FAQ's "on-chain or off-chain platforms" still means listing one `DLTPlatform` per platform and describing custody in `Role`. Here: `Role` = `... registration and custody (on-chain, Noto UTXO under the Pente notary)` *(inference)*.

**Check against the pack's two DLT examples.** Both validate against the v2.1 XSD (lxml, no network).
- `dlt-example1` is public Ethereum: `Accessibility` PUBLIC, `Role` `Registration`, operator party with PLATFORM_OPERATOR, `Name` DEEP, `Identifier/MIC`. It has one `SmartContract` with an address and `Token` {`SECURITY`, `ERC-20`}, and `SpecifiedDenomination` in `TOKEN`. That denomination makes it fail the v2.0 XSD.
- `dlt-example2` is the closest match to this sandbox: `Type` `Hyperledger Besu`, `Accessibility` PERMISSIONED, `Role` `Registration, Clearing and Settlement`, and a single bank operator with PLATFORM_OPERATOR. It has no `SmartContract`.
- Neither example uses `DLTBondIndicator`, `Decentralised`, `Identifier/Custom`, `SmartContractName`, `SmartContractPublicKey` or `ExecutionTime`. So the rows below that use them rest on the XSD alone.
- `TokenType` is free text. The example writes `SECURITY` and the User Guide writes `Security,Cash`. Use upper case (`SECURITY`, `CASH`) to match the example *(inference)*.

| BDT element | Noto + Pente value | Fit |
|---|---|---|
| `Product/DLTBondIndicator` | `true` | good |
| `DLTPlatform/Type` | `Hyperledger Besu` with `LF Decentralized Trust Paladin` (Noto, Pente) | good, free text; "R" in the User Guide |
| `DLTPlatform/Accessibility` | `PERMISSIONED` (or `PRIVATE`) | good (`ENUM:L1626`) *(inference)* |
| `DLTPlatform/Role` | `Issuance, registration, DvP settlement against RD, asset servicing` | free text |
| `DLTPlatform/Operator` | Bank Indonesia, `PartyRoleType` PLATFORM_OPERATOR, `Decentralised=false` | good (sandbox is BI-operated); "R" in the User Guide; same shape as `dlt-example2` |
| `DLTPlatform/Identifier` | `Custom` = Besu chain id `?`; no DTI | weak |
| `SmartContract` #1: bond token | `Name` series code; `Type` `Paladin Noto (notaryMode hooks, factoryVersion 2)`; `Address` Noto contract; `Token/TokenType` `SECURITY`; `TokenTechnicalReference` `Paladin Noto v1.0.0` | good for the address. Noto is a notarised UTXO token, so "balance at address" readers get nothing. |
| `SmartContract` #2: public terms | `BondTrackerPublic` address; description: `issueDate`, `maturityDate`, `faceValue`, `currencyToken` | good. These are the only on-ledger terms (#21 §5.4). |
| `SmartContract` #3: hook group | Pente group base-ledger address, which is also the Noto notary; `Type` `Paladin Pente privacy group` | **gap**. BDT has no privacy-group concept. The private `BondTracker` and `InvestorList` addresses live inside the group and can only go in `Description`. |
| `SmartContract` #4: settlement token | RD Noto address; `TokenType` `CASH`; party CASH_TOKEN_MANAGER = BI | workable *(inference)* |
| `SmartContract` #5: DvP | atom factory address; `Name` `Settlement` | workable |
| `SmartContractPublicKey` | n/a: the notary is the group's eth address, not a key | n/a |
| (token decimals, unit scale) | Noto `decimals` = 4; RD unit scale | **gap**: no BDT element |
| (term updates after deploy) | none. Contracts fix the terms (#21 §5.4) | BDT is a document, not a state machine. `DocumentStatus` / `DocumentVersion` version the record off-chain. |

Upshot *(inference)*: BDT works as the **off-chain term-sheet record** for each Series, emitted by the app from the template, with DLT addresses filled in after deploy. Only the five ledger fields (name, symbol, issue date, maturity date, face value) must match on-ledger state. A BDT hash or `DocumentLink` could be stored next to `BondTrackerPublic`, but no contract field holds it today.

## 5. Change note: v1.2 → v2.0 → v2.1

- **v1.2 (Feb 2024)** added a DLT extension to the vanilla-bond taxonomy [FAQ] §5.1.
- **v2.0 (27 Mar 2026 per the User Guide release table; ICMA's news item is dated 27 Apr 2026)** grew from over 100 to over 300 fields. It added issuance programmes, standalone notes, multiple tranches, TAPs and Global Notes; more detail for registration, safekeeping and asset servicing; and more DLT features [FAQ] §5.1, [ICMA-page] news 27 Apr 2026. A new `SeriesTrancheClass` group lets each tranche, series or class inherit from the parent issuance [FAQ] §9.2. JSON is offered alongside XML [FAQ] §5.4.
- What matters here: `IssuanceType` TAP and `ReOpen` model reopenings. `SeriesTrancheClass/Tranche` can hold per-tranche amounts. New `PartyRoleType` codes TOKENISATION_MANAGER, CASH_TOKEN_MANAGER, PLATFORM_OPERATOR and CRYPTO_SECURITIES_REGISTRAR (`ENUM:L21`) match the glossary's **Tokenization Operator** and RD roles. Field names differ from the v1.x names quoted in the MAS GFIF appendix (#22 note). For example, "Call/Put Option" became `Product/Optionality` and "Business Days" became `Product/BusinessDayCenter` *(inference from name comparison; the v1.2 XSD was not read)*.
- **v2.1 (12 Aug 2026; ICMA's page says "last update: 20 August 2026"):** a minor release. The User Guide release table and the Reference Sheet tab "BDT2.1 Field Changes" list the same changes. Both call the list "not exhaustive".

### v2.0.0 [MIRROR] → v2.1 [PACK] XSD diff

Method: parse both sets of three XSDs with Python (`xml.etree`, `expat`). Compare named simple types (base, enumerations, patterns, facets) and named complex types (child elements, type, `minOccurs`, `maxOccurs`). Flatten every element path from `Document` and compare. Diff every `xs:documentation` string. Result: 1,105 paths in v2.0 and 1,188 in v2.1. 83 paths were added, 0 removed, and 0 changed type or cardinality. All 83 added paths are optional.

| Change | Where | Matters for the template? |
|---|---|---|
| `AmountType` adds `TOKEN` | `ENUM:L1609` | yes, face value row (§1.1). Keep NOMINAL. |
| `Issuance/ExecutionTime` (`ISOTime`, new type `TR:L29`) | `XSD:L389` | yes, issue date row (§1.2). Optional mint time. |
| `Issuance/Tap` (boolean) and new definition text for `IssuanceType` code `TAP` | `XSD:L258` | yes, issuance type row (§1.4) |
| `PartyType` `FINANCIALINSTITUTION` → `FINANCIAL_INSTITUTION` | `ENUM:L290` | minor. Party row (§2). Breaks v2.0 documents that use the old code. |
| `Issuance/ReferenceSecurity` (0..n, new type `ReferenceSecurityAndSpread` {`Security`, `ReofferSpreadToReferenceSecurity`}) | `XSD:L459`, `L3191` | no. It is for reoffer spreads against a benchmark bond. SRBI and SBN auctions are rate or yield auctions. |
| `PriceYieldDiscount` adds optional `Spread` (so `ZeroCoupon/Yield`, `ReferencePrice`, `Benchmark/Price`, `AllIn` gain it) | `XSD:L1144` | no |
| `ManufacturerTargetMarketType` adds `EU_MIFIR_RETAIL_PROF_ECPS`, `UK_MIFIR_RETAIL_PROF_ECPS`; `ManufacturerTargetMarket` adds free-text `Other` | `ENUM:L913` | no (EU or UK MiFIR) |
| Wording fixes in five `PartyRoleType` definitions (ISSUER, MARKET_PRACTICE_ADVISOR, CONVERSION_AGENT, EXCHANGE_AGENT, BILLING_AND_DELIVERY_AGENT) | `ENUM:L21` | no. BILLING_AND_DELIVERY_AGENT's v2.0 definition was garbled ("administer financial and distribution of principal and interest"). It now reads "distribution of new securities to investors". |

Three of these changes are not in ICMA's change list: `PriceYieldDiscount/Spread`, `ManufacturerTargetMarket/Other` and the role wording. The list's "Corrected typo Etherem to Ethereum" matches nothing in either XSD set: the mirror already says "Ethereum". The typo was probably in the v2.0 Reference Sheet or examples *(inference)*. The 13 pack examples all validate against the v2.1 XSD. Four fail against the v2.0.0 mirror, each on a v2.1 addition: `TOKEN`, `ExecutionTime`, `Tap` and `FINANCIAL_INSTITUTION`.

**Was the mirror a faithful v2.0.0?** Yes, as far as the pack can show it. ICMA publishes no v2.0 file or hash in the 2.1 pack, so this is indirect evidence:
- Every change that ICMA's 2.1 list describes is absent from the mirror, in exactly the v2.0 state the list implies. For example, the mirror has `FINANCIALINSTITUTION` and lacks `TOKEN`, `ExecutionTime`, `Tap` and `ReferenceSecurity`.
- Apart from these changes the files are line-identical. A line diff shows 65 lines in the main XSD, 12 in the type restrictions and 29 in the enums, all from the changes in the table and the version attribute.
- 248 of the 261 fields named in the "BDT2.0 Field Changes" tab exist in the mirror. The other 13 use names that exist in neither version (e.g. `DocumentCommon`, `FungibleIndicator`, `PlatformExtension`), so the tab is out of date, not the mirror.
- The line endings (CRLF; CR-only for the enums file) and the XMLSpy header match ICMA's files.

## Open points (`?`)

- ISINs for SRBI and FR series. ICMA_ACT/ACT or ISDA_ACT/ACT for FR. FR rounding and record date (carried over from #21).
- Business-day calendar id for `BusinessDayCenter`. Besu chain id for `DLTPlatform/Identifier`.
- BDT `PartyType` for a central bank (no specific code; nearest `FINANCIAL_INSTITUTION` or `NATIONAL`).
- Whether to fill `Issuance/ExecutionTime` with the Noto mint time, and in which time zone.
- On-chain or off-chain custody has no BDT element (checked in v2.1). Asking ICMA's BDT working group (FinTech@icmagroup.org) whether the FAQ sentence means `DLTPlatform/Role` text is outward-facing, so not done here.

## Sources

- [ICMA-page]: https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/ (read 2026-12-17: "Download the ICMA Bond Data Taxonomy pack (2.1) (last update: 20 August 2026)", pack contents list, news items)
- [ICMA-pack]: https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/icma-bond-data-taxonomy-pack/ (registration form; not needed, see [PACK])
- [PACK]: ICMA BDT v2.1 pack, https://www.icmagroup.org/assets/documents/Regulatory/FinTech/Bond-data-taxonomy/ICMA-Bond-Data-Taxonomy-v2.1-2026-08-12.zip (public URL, no registration; downloaded for #26). Contents used:
  - `xsd/icma-bond-data-taxonomy.xsd`, `-enums.xsd` and `-type-restrictions.xsd` (`version="2.1.0"`)
  - `ICMA Bond Data Taxonomy reference sheet 2.1 (12082026).xlsx`, tabs "BDT2.1 ReferenceSheet" (855 rows; flag columns `minOccurs` and `maxOccurs`), "All Enumeration Codes", "BDT2.1 Field Changes" and "BDT2.0 Field Changes"
  - `ICMA Bond Data Taxonomy User Guide 2.1.pdf` (release table pp. 4-6, DLT Extension §7 pp. 29-31)
  - 13 XML examples, including `icma-bond-data-taxonomy-v2-dlt-example1.xml` and `-dlt-example2.xml`

  All of it was parsed as data with `python3 -I` (`xml.etree`, `expat`, `zipfile` for the xlsx, `pdftotext`, and lxml schema validation with network and entities off). Nothing in it was executed.
- [FAQ]: ICMA Bond Data Taxonomy FAQs, April 2026, https://www.icmagroup.org/assets/documents/Regulatory/FinTech/Bond-data-taxonomy/ICMA-Bond-Data-Taxonomy-FAQs-April-2026-280426.pdf (§1.1 pack contents, §3.2 Reference Sheet tabs, §5.1 versions, §6.1 terms, §7.1 DLT fields, §9.2 SeriesTrancheClass)
- [MIRROR]: third-party copy of ICMA BDT v2.0.0 XSDs and an example XML, `MowCop/open-source-digital-bond-term-sheet` at commit `5051f94` (2026-09-30), `schema/icma-bond-data-taxonomy.xsd`, `schema/icma-bond-data-taxonomy-enums.xsd`, `schema/icma-bond-data-taxonomy-type-restrictions.xsd`, `schema/icma-bond-data-taxonomy-v2-basic-vanilla-bond.xml`. https://github.com/MowCop/open-source-digital-bond-term-sheet/tree/5051f94/schema. Parsed with Python `xml.etree` (1,105 element paths from `Document`). Treated as data; nothing executed. The first draft (#25) used this copy. The comparison with [PACK] is in §5.
- #21 note: `docs/research/2026-12-17-asset-config-fields.md` on branch `research/asset-config-fields` (field list, presets, Indonesian legal sources PADG 20/2025, PMK 111/2024, DJPPR memos).
- #22 note: `docs/research/2026-12-17-roles-policies.md` on branch `research/roles-policies` (BDT v1.x names via MAS GFIF §12.1; PADG 20/2025 Pasal 82(5)).
- Ledger context: [2026-12-17-rd-dfabi-sandbox-v2-research.md](2026-12-17-rd-dfabi-sandbox-v2-research.md).
- Not usable: MAS GFIF PDF (the server returned HTML to the script, so the v1.x appendix was not re-read here).
