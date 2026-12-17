# Fixed Income Bond fields mapped to the ICMA Bond Data Taxonomy

Date: 2026-12-17. Ticket: [#25](https://github.com/radityaaa43/RD-v2/issues/25). Input: the #21 field tables (`docs/research/2026-12-17-asset-config-fields.md` on branch `research/asset-config-fields`). Status: research input for the Fixed Income Bond template. Nothing here was run against the cluster.

## Answer

**The v2.1 pack could not be read. This mapping uses BDT v2.0.0 and must be checked against v2.1.** ICMA's page offers "the ICMA Bond Data Taxonomy pack (2.1) (last update: 20 August 2026)" [ICMA-page]. The download sits behind a form that asks for name, email and company [ICMA-pack]. I did not submit it. ICMA publishes no v2.1 changelog. The FAQ (April 2026) describes v2.0 only [FAQ]. The element paths below come from a public copy of the v2.0.0 XSDs in a third-party Apache-2.0 repo [MIRROR]. Its header carries ICMA's terms of use, word for word as in [FAQ] §6.1, and `xs:schema version="2.0.0"` (`XSD:L20`). I could not check it against ICMA's own file. Every row is therefore marked **2.0**.

What the v2.0 XSD shows:
- **Almost every term-sheet field is optional.** Only `DocumentInformation` (`BDTVersion`, `DocumentDate`, `DocumentStatus`, one `DocumentContacts/Name`) is required in every document. Inside an element that is present, a few children are required: `Product/Maturity` (1..1, `XSD:L749`), `Amount/Value` and `Amount/AmountType` (`XSD:L1953`), and `RecordDate/ReferenceDateDescription` and `NumberOfDays` (`XSD:L1983`). "Mandatory" in the table means XSD `minOccurs`. The Reference Sheet may define more (not read, `?`).
- **The template's core fields all have a BDT home:** pricing type, face value, currency, issue and settlement date, maturity, coupon rate, frequency, payable dates, first and last coupon (with long or short stub), day count, business-day rule and calendar, record-date offset, redemption at par, auction flag, reopening.
- **Pricing type and coupon type collapse into one BDT code:** `InterestType` = `ZERO_COUPON` for SRBI, `FIXED` for SBN (`ENUM:L656`).
- **BDT cannot express these, so they stay sandbox extensions:** the true-discount formula, coupon rounding, business days in the record-date offset, auction mechanics, per-winner prices, ledger unit scale and token symbol.
- **The SRBI series code is not an ISIN.** `IDSR191127364S` is 14 characters. The BDT ISIN type requires 12 (`TR:L53`). This settles one open `?` from #21.
- **Noto + Pente fits only roughly into the DLT block.** `DLTPlatform/SmartContract` can list the Noto token, `BondTrackerPublic`, the Pente group and the atom factory by base-ledger address. BDT has no field for a privacy group, a contract address inside a group, a notary, or token decimals.

Conventions. `IDG` = `/Document/ICMABondDataTaxonomy/IssuanceDataGroup`. `XSD:Lnnn`, `ENUM:Lnnn` and `TR:Lnnn` are line numbers in the mirrored `icma-bond-data-taxonomy.xsd`, `-enums.xsd` and `-type-restrictions.xsd` [MIRROR]. "opt" = `minOccurs="0"`. "req-in-parent" = required once its parent is present. Inference is marked *(inference)*. Unverified points are marked `?`. Preset examples: SRBI = `IDSR191127364S` (settled 20 Nov 2026, matures 19 Nov 2027). SBN = `FR0113` (settled 26 Nov 2026, matures 15 Apr 2047). Both come from #21.

## 1. Mapping table: template field → BDT

### 1.1 Identity and amounts

| Template field (#21) | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Product (preset) | none. Nearest: `IDG/Product/ProductClassification` (custom extension XSD; `ClassificationDetails/Provider` req-in-parent) | `BDTExtensionDetails` | opt | `SRBI` via sandbox extension | `SBN` via sandbox extension | 2.0 | `XSD:L812`, `L1925`, `L2965` *(inference: use the extension hook)* |
| Series code | `IDG/Product/SecurityShortName` and `IDG/Product/SecurityIdentifierList/SecurityIdentifier/OtherIdentifier/{Identifier, OtherIdentifierSchema}` | string | opt | `IDSR191127364S`; schema `BI SRBI series code` | `FR0113`; schema `DJPPR series code` | 2.0 | `XSD:L652`, `L1069`, `L3053`. BDT's `SeriesIdentifier` is for "a note under a programme with multiple series" (`XSD:L1043`), not this case *(inference)* |
| Series name | `IDG/Product/SecurityLongName` | string | opt | `SRBI 12M 19-Nov-2027` | `Obligasi Negara FR0113` | 2.0 | `XSD:L659` |
| ISIN | `IDG/Product/SecurityIdentifierList/SecurityIdentifier/ISIN` | `ISINOct2015Identifier`, pattern `[A-Z]{2}[A-Z0-9]{9}[0-9]` | opt | `?`. The series code is not an ISIN: 14 characters against the 12 the pattern needs. | `?` | 2.0 | `XSD:L964`; `TR:L53` |
| Settlement asset (active RD) | currency in `IDG/Issuance/SettlementCurrency` and `PaymentCurrency`. Token in `IDG/Issuance/DLTPlatform/SmartContract` (RD Noto entry, see §4). Role `CASH_TOKEN_MANAGER` in `IDG/PartyGroup/Party/PartyRole/PartyRoleType`. | ISO 4217; free text; enum | opt | `IDR`; RD Noto address; BI | same | 2.0 | `XSD:L354`, `L361`, `L1790`; `ENUM:L21` *(inference: BDT has no "settlement token" link)* |
| Currency | `IDG/Issuance/SpecifiedCurrency` | `ISOCurrencyCode` `[A-Z]{3}` | opt | `IDR` | `IDR` | 2.0 | `XSD:L347`; `TR:L29` |
| Face value per unit | `IDG/Issuance/SpecifiedDenomination/{Value, AmountType, Currency}`, plus `IDG/Issuance/CalculationAmount` for coupon and redemption calculations | decimal; `AmountType` ∈ {NOMINAL, MONEY, UNIT, PERCENT} | opt (`Value`, `AmountType` req-in-parent) | `1000000` NOMINAL IDR | `1000000` NOMINAL IDR | 2.0 | `XSD:L270`, `L298`, `L1953`; `ENUM:L1597`. Definition: "the unit value, par or face value of each bond" |
| Underlying asset | `IDG/Product/UnderlyingProducts` (a nested `Product`, 0..n) | `Product` | opt | SBN held by BI (identifier `?`) | n/a | 2.0 | `XSD:L844` |

### 1.2 Dates

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Issue (settlement) date | `IDG/Issuance/IssueDate` and `IDG/Issuance/SettlementDate` | `ISODate` | opt | `2026-11-20` (both) | `2026-11-26` (both) | 2.0 | `XSD:L375`, `L382`. BDT separates the legal issue date from the delivery date. Indonesian SUN and SRBI exist from the settlement date (#21 §2.2), so both carry the same value *(inference)*. |
| Maturity date | `IDG/Product/Maturity/{MaturityType, MaturityDate}` | `MaturityType` ∈ {FIXED, PERPETUAL, EXTENDIBLE}; `ISODate` | **`Maturity` req-in-parent (1..1)**; children opt | FIXED, `2027-11-19` | FIXED, `2047-04-15` | 2.0 | `XSD:L749`, `L1994`; `ENUM:L1653` |
| Tenor | none (derived) | — | — | 364 days | 20 years | 2.0 | No tenor element in `Product` or `Issuance` (XSD read in full) |
| Business-day calendar | `IDG/Product/BusinessDayCenter/{SettlementSystemCalendar \| CityCalendar}` | `SystemIdentifier` or string | opt | `?` (for example `CityCalendar=JKT` or the BI-SSSS calendar) | `?` | 2.0 | `XSD:L791`, `L2739` |
| (business-day rule, not in #21) | `IDG/Product/BusinessDayConvention/{BusinessDayAdjustment, InterestCalculationAdjustment}` | {FOLLOWING, PRECEDING, MODIFIED_FOLLOWING}; {UNADJUSTED, ADJUSTED} | opt | FOLLOWING, UNADJUSTED (a maturity on a holiday moves to the next business day with no extra discount) | `?` | 2.0 | `XSD:L784`; `ENUM:L1011`, `L1037`; SRBI rule from #22 note, citing PADG 20/2025 Pasal 82(5) |

### 1.3 Pricing and cash flows

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI preset | SBN preset | Ver | Source |
|---|---|---|---|---|---|---|---|
| Pricing type | `IDG/Product/InterestPayment/InterestType` | {FIXED, FLOATING, ZERO_COUPON, INDEX_LINKED_INTEREST, RESET, VARIABLE, PAYMENT_IN_KIND} | opt | `ZERO_COUPON` | `FIXED` | 2.0 | `XSD:L1312`; `ENUM:L656` |
| Discount convention | partly: `IDG/Product/InterestPayment/ZeroCoupon/DayCountFraction` | `DayCountFraction` enum | opt | `ACT/360` *(inference: PADG uses calendar days on a 360 basis)*. The true-discount formula itself is **not representable**, so it is an extension. | n/a | 2.0 | `XSD:L1731`; `ENUM:L702` |
| Coupon type | same element as pricing type (`InterestType`) | as above | opt | n/a | `FIXED` | 2.0 | `ENUM:L656` |
| Coupon rate | `IDG/Product/InterestPayment/FixedRatePayment/InterestRate` | decimal in percent (`1.0` = 1 %, *inference from the example file*) | opt | n/a | `7.375` | 2.0 | `XSD:L1599`; [MIRROR] example XML `<InterestRate>1.0</InterestRate>` |
| Coupon frequency | `…/FixedRatePayment/InterestPayments/InterestPaymentFrequency` | {ANNUALLY, SEMIANNUALLY, QUARTERLY, MONTHLY, BIANNUALLY, BIMONTHLY, WEEKLY, FORTNIGHTLY, ADHOC, ATMATURITY, NONE} ∪ Other | opt | omit (`ZeroCoupon` branch) | `SEMIANNUALLY` | 2.0 | `XSD:L1506`; `ENUM:L1057` (`InterestPaymentFrequencyList`) |
| Coupon payment dates | `…/InterestPayments/PayableDate/{Day, Month}` (0..n); optional full list in `ScheduledPaymentDates` | integers | opt | n/a | `{15,4}`, `{15,10}` | 2.0 | `XSD:L1513`, `L1577` |
| First coupon date | `…/InterestPayments/FirstPayment/{PaymentDate, BrokenDateProvision/BrokenDateType, Amount}` | `ISODate`; {LONG, SHORT} | opt | n/a | `2027-04-15`, `LONG` | 2.0 | `XSD:L1520`, `L1560`, `L2883`; `ENUM` `BrokenDateType` |
| Last coupon date | `…/InterestPayments/LastPayment/PaymentDate` | `ISODate` | opt | n/a | `2047-04-15` | 2.0 | `XSD:L1527` |
| (accrual start, not in #21) | `…/FixedRatePayment/InterestCommencementDate` | `ISODate` | opt | n/a | `2026-11-26` *(inference: accrual starts at settlement)* `?` | 2.0 | `XSD:L1611` |
| Day count | `…/FixedRatePayment/DayCountFraction` (also `Product/DayCountFraction`) | {ICMA_ACT/ACT, ISDA_ACT/ACT, ACT/ACT, ACT/360, ACT/365, 30/360, …} | opt | `ACT/360` (on `ZeroCoupon`) | `ACT/ACT` variant `?`: DJPPR says "actual per actual" (ORI memo) and does not say ICMA or ISDA | 2.0 | `XSD:L1617`, `L777`; `ENUM:L702` |
| Coupon rounding | **none** | — | — | n/a | whole rupiah (ORI rule, `?` for FR) | 2.0 | No rounding element in the XSD (searched all 1,105 element paths) |
| Record-date offset | `IDG/Issuance/RecordDate/{ReferenceDateDescription, NumberOfDays}` | string; integer | opt (both children req-in-parent) | `?` (not in PADG 20/2025) | `Coupon Payment Date or Maturity Date`, `2` | 2.0 | `XSD:L616`, `L1983`. BDT: "number of days prior to payment date to determine holders of record". **Business-day versus calendar-day is not coded**: write it in the description text. |
| Redemption amount | `IDG/Issuance/Redemption/{RedemptionType, FinalRedemptionPercentage, FinalRedemptionDate}` | {MATURITY, ISSUER_CALL, INVESTOR_PUT, …}; decimal; date | opt | MATURITY, `100`, `2027-11-19` | MATURITY, `100`, `2047-04-15` | 2.0 | `XSD:L604`, `L2021`, `L2035`, `L2098`; `ENUM:L1675` |
| Early redemption / buyback | `IDG/Product/Optionality` (0..3) and/or extra `Redemption` with `RedemptionType` | {CALL, PUT, CHANGE_OF_CONTROL_PUT_EVENT, NOT_APPLICABLE} | opt | `NOT_APPLICABLE` in the sandbox (out of scope per #22). Legal SRBI early redemption as `ISSUER_CALL` `?` | `NOT_APPLICABLE` (a buyback is not a call) *(inference)* | 2.0 | `XSD:L798`; `ENUM:L739`, `L1675` |

### 1.4 Per tranche or auction (not deploy fields)

| Template field | BDT element path | Type / code list | BDT mandatory? | SRBI | SBN | Ver | Source |
|---|---|---|---|---|---|---|---|
| Issuance type | `IDG/Issuance/IssuanceType`, `IDG/Issuance/ReOpen`, `IDG/Issuance/Fungible` | {PROGRAMME, GLOBAL_NOTE, STANDALONE, PROGRAMME_NOTE, TAP, SERIES, TRANCHE, CLASS}; boolean | opt | `STANDALONE`; reissuance → `TAP` + `ReOpen=true` | same | 2.0 | `XSD:L215`, `L251`, `L258`; `ENUM:L392` *(inference: a reopening = TAP)* |
| Auction method | `IDG/Issuance/MethodOfDistribution/Auction` (an `xs:choice` with `DistributionMethod`, `PrivatePlacement`, `Confidential`) | boolean | opt | `true`; fixed-rate or variable-rate tender → extension | `true`; multiple price → extension | 2.0 | `XSD:L532`, `L2466`, `L2485` |
| Auction date | `IDG/Issuance/PricingDate` | `ISODate` | opt | `2026-11-20` | `2026-11-24` | 2.0 | `XSD:L368` ("the date the transaction is priced") *(inference)* |
| Auction window | none | — | — | extension | extension | 2.0 | — |
| Indicative / maximum target | `IDG/Issuance/MaximumAmount` (nearest) | `Amount` | opt | `?` | e.g. `30000000000000` IDR target; maximum 150 % → extension | 2.0 | `XSD:L333` *(inference: semantics differ)* |
| Tranche amount | `IDG/Product/AggregateNominalAmount`, `OutstandingAmountBeforeIncrease` / `AfterIncrease`; `IDG/Issuance/TotalAggregateAmount` | `Amount` | opt | awarded total | awarded total | 2.0 | `XSD:L728`, `L312` |
| Tranche as a sub-issue | `IDG/SeriesTrancheClass/Tranche/{TrancheIdentifier, TrancheAmount, IssuanceDataGroup}` (choice with `Series`, `Class`) | — | opt | optional | optional | 2.0 | `XSD:L1799`, `L1811`, `L1850`; [FAQ] §9.2 |
| `discountPrice` (per round) | `IDG/Issuance/IssuePrice/{Value, PriceType}`; for discount products also `…/ZeroCoupon/ReferencePrice` or `Yield/Discount` | decimal; {PERCENT, ABSOLUTE, SPREAD, BASIS_POINT} | opt | weighted-average rate, e.g. `6.84460` (rate) | price `?` | 2.0 | `XSD:L403`, `L1729`, `L1730`; `ENUM:L1605` |
| `minimumDenomination` (sale multiple) | `IDG/Issuance/IntegralMultiples` (closest); `MinimumDenomination` is the minimum purchase | `Amount` | opt | `?` | `?` | 2.0 | `XSD:L291`, `L277`. The ledger rule "every sale total is a multiple" is closer to `IntegralMultiples` *(inference)* |
| Minimum bid, bid multiple, rate tick, allotment rounding | none | — | — | extension | extension | 2.0 | — |
| Settlement lag | none (derive from `PricingDate` and `SettlementDate`) | — | — | ≤ T+1 | T+2 | 2.0 | — |
| Per-winner award price / rate | none (allocation level) | — | — | extension | extension | 2.0 | — |

## 2. BDT elements worth adding to the template

All are optional in v2.0. Each costs one form field or one constant per Product.

| BDT element | Why | Suggested value |
|---|---|---|
| `DocumentInformation/{BDTVersion, DocumentDate, DocumentStatus, DocumentContacts/Name}` | Required to emit any valid BDT document (`XSD:L3096`) | `BDTVersion` `2.1.0` once verified; `DocumentStatus` ∈ {PENDING, ISSUED, WITHDRAWN} (`ENUM:L1776`) |
| `Product/DLTBondIndicator` | Marks the bond as DLT-native (`XSD:L824`) | `true` |
| `Product/BusinessDayConvention` | The record-date and maturity roll rule is in force law (SRBI) | see §1.2 |
| `Product/BusinessDayCenter` | Holiday source, already a #21 field without a format | sandbox calendar id |
| `FixedRatePayment/InterestCommencementDate` | Accrual start for the long first coupon | settlement date `?` |
| `Issuance/PaymentCurrency`, `SettlementCurrency` | Pins IDR for coupon and DvP | `IDR` |
| `Issuance/Redemption` | Makes "par at maturity" explicit | MATURITY, 100 |
| `Issuance/GoverningLaw/CountryCode` | Term-sheet basic | `ID` *(inference)* |
| `Issuance/MethodOfDistribution/Auction`, `Issuance/PricingDate` | Both products are auctioned | `true`; auction date |
| `Issuance/IssuanceType`, `ReOpen` | Reopening is a real flow (SRBI reissuance, SBN reopening) | `STANDALONE` / `TAP` |
| `Product/SecurityIdentifierList/SecurityIdentifier/{ISIN, DTI}` | Identifier slots: ISIN for real series, DTI if one is ever assigned | `?` |
| `Product/InitialFormOfNote/{PhysicalFormOfNote, LegalTitleFormOfNote}` | Form of the security | `DEMATERIALISED`; `BOOK_ENTRY` or `REGISTERED` `?` (`ENUM:L586`, `L618`) |
| `Product/UnderlyingProducts` | SRBI is backed by SBN | SBN reference |
| `Issuance/IssuanceDocumentation/DocumentDetail` | Links to PADG 20/2025, PMK 111/2024, auction memo | URLs |
| `PartyGroup/Party` (roles) | ISSUER, TOKENISATION_MANAGER, PLATFORM_OPERATOR, CALCULATION_AGENT, PAYING_AGENT, CASH_TOKEN_MANAGER exist in `PartyRoleType` (`ENUM:L21`). **Owned by #22.** | SRBI: BI = ISSUER. SBN: Republic of Indonesia = ISSUER (`PartyType` SOVEREIGN, `ENUM:L290`), BI = TOKENISATION_MANAGER. BI's `PartyType` has no "central bank" code `?` |

Skipped as not relevant here: Listing, SellingRestrictions (#22), Tax, Fee, Proceeds, ESGLabel, MREL, FloatingRatePayment, ForeignExchangeRateProvision.

## 3. Sandbox extensions not in BDT

Keep these outside the BDT namespace, for example in a `ProductClassification` extension with `Provider = RD-v2 sandbox` (`XSD:L812`, `L1925`) *(inference)*:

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

BDT v2.0 DLT coverage: `Product/DLTBondIndicator` and one or more `Issuance/DLTPlatform` blocks. Each block has `Type`, `Accessibility`, `Role`, `Operator` (party + `Decentralised`), `Name`, `Fee`, `Identifier` {MIC, LEI, DTI, BlockChainAddress, Custom} and 0..n `SmartContract` {Name, Description, Type, Address, PublicKey, 0..n `Token` {TokenType, TokenTechnicalReference, TokenTechnicalReferenceIdentifier}} (`XSD:L1740`-`L1790`, `L2895`, `L2941`). This matches [FAQ] §7.1 except one point: the FAQ says custody "can also be defined through indicating on-chain or off-chain platforms". No such element exists in the v2.0 XSD (searched for on-chain, off-chain, custody, wallet, ledger). It may exist only in v2.1, or be meant via `DLTPlatform/Role` free text `?`.

| BDT element | Noto + Pente value | Fit |
|---|---|---|
| `Product/DLTBondIndicator` | `true` | good |
| `DLTPlatform/Type` | `Hyperledger Besu` with `LF Decentralized Trust Paladin` (Noto, Pente) | good, free text |
| `DLTPlatform/Accessibility` | `PERMISSIONED` (or `PRIVATE`) | good (`ENUM:L1613`) *(inference)* |
| `DLTPlatform/Role` | `Issuance, registration, DvP settlement against RD, asset servicing` | free text |
| `DLTPlatform/Operator` | Bank Indonesia, `PartyRoleType` PLATFORM_OPERATOR, `Decentralised=false` | good (sandbox is BI-operated) |
| `DLTPlatform/Identifier` | `Custom` = Besu chain id `?`; no DTI | weak |
| `SmartContract` #1: bond token | `Name` series code; `Type` `Paladin Noto (notaryMode hooks, factoryVersion 2)`; `Address` Noto contract; `Token/TokenType` `Security`; `TokenTechnicalReference` `Paladin Noto v1.0.0` | good for the address. Noto is a notarised UTXO token, so "balance at address" readers get nothing. |
| `SmartContract` #2: public terms | `BondTrackerPublic` address; description: `issueDate`, `maturityDate`, `faceValue`, `currencyToken` | good. These are the only on-ledger terms (#21 §5.4). |
| `SmartContract` #3: hook group | Pente group base-ledger address, which is also the Noto notary; `Type` `Paladin Pente privacy group` | **gap**. BDT has no privacy-group concept. The private `BondTracker` and `InvestorList` addresses live inside the group and can only go in `Description`. |
| `SmartContract` #4: settlement token | RD Noto address; `TokenType` `Cash`; party CASH_TOKEN_MANAGER = BI | workable *(inference)* |
| `SmartContract` #5: DvP | atom factory address; `Name` `Settlement` | workable |
| `SmartContractPublicKey` | n/a: the notary is the group's eth address, not a key | n/a |
| (token decimals, unit scale) | Noto `decimals` = 4; RD unit scale | **gap**: no BDT element |
| (term updates after deploy) | none. Contracts fix the terms (#21 §5.4) | BDT is a document, not a state machine. `DocumentStatus` / `DocumentVersion` version the record off-chain. |

Upshot *(inference)*: BDT works as the **off-chain term-sheet record** for each Series, emitted by the app from the template, with DLT addresses filled in after deploy. Only the five ledger fields (name, symbol, issue date, maturity date, face value) must match on-ledger state. A BDT hash or `DocumentLink` could be stored next to `BondTrackerPublic`, but no contract field holds it today.

## 5. Change note: v1.2 → v2.0 → v2.1

- **v1.2 (Feb 2024)** added a DLT extension to the vanilla-bond taxonomy [FAQ] §5.1.
- **v2.0 (27 Apr 2026)** grew from over 100 to over 300 fields. It added issuance programmes, standalone notes, multiple tranches, TAPs and Global Notes; more detail for registration, safekeeping and asset servicing; and more DLT features [FAQ] §5.1, [ICMA-page] news 27 Apr 2026. A new `SeriesTrancheClass` group lets each tranche, series or class inherit from the parent issuance [FAQ] §9.2. JSON is offered alongside XML [FAQ] §5.4.
- What matters here: `IssuanceType` TAP and `ReOpen` model reopenings. `SeriesTrancheClass/Tranche` can hold per-tranche amounts. New `PartyRoleType` codes TOKENISATION_MANAGER, CASH_TOKEN_MANAGER, PLATFORM_OPERATOR and CRYPTO_SECURITIES_REGISTRAR (`ENUM:L21`) match the glossary's **Tokenization Operator** and RD roles. Field names differ from the v1.x names quoted in the MAS GFIF appendix (#22 note). For example, "Call/Put Option" became `Product/Optionality` and "Business Days" became `Product/BusinessDayCenter` *(inference from name comparison; the v1.2 XSD was not read)*.
- **v2.1 (pack dated 20 Aug 2026):** changes unknown `?`. No public release note. The FAQ still describes v2.0. The page still lists "Introduction to ICMA BDT 2.0 PowerPoint" in the 2.1 pack [ICMA-page], which suggests a minor revision *(inference)*.

## Open points (`?`)

- **v2.1 verification.** Someone must download the 2.1 pack by hand through the ICMA form. Then diff its XSD against the mirrored v2.0.0 (paths, `minOccurs`, enums) and read the Reference Sheet's column key for any "mandatory" flag.
- Integrity of the mirror against ICMA's original v2.0.0 file (no ICMA hash published).
- ISINs for SRBI and FR series. ICMA_ACT/ACT or ISDA_ACT/ACT for FR. FR rounding and record date (carried over from #21).
- Business-day calendar id for `BusinessDayCenter`. Besu chain id for `DLTPlatform/Identifier`.
- BDT `PartyType` for a central bank (no specific code).
- The FAQ's "on-chain or off-chain custody" element: not found in v2.0.

## Sources

- [ICMA-page]: https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/ (read 2026-12-17: "Download the ICMA Bond Data Taxonomy pack (2.1) (last update: 20 August 2026)", pack contents list, news items)
- [ICMA-pack]: https://www.icmagroup.org/fintech-and-digitalisation/fintech-advisory-committee-and-related-groups/bond-data-taxonomy/icma-bond-data-taxonomy-pack/ (registration form: first name, last name, email, company; **not submitted**)
- [FAQ]: ICMA Bond Data Taxonomy FAQs, April 2026, https://www.icmagroup.org/assets/documents/Regulatory/FinTech/Bond-data-taxonomy/ICMA-Bond-Data-Taxonomy-FAQs-April-2026-280426.pdf (§1.1 pack contents, §3.2 Reference Sheet tabs, §5.1 versions, §6.1 terms, §7.1 DLT fields, §9.2 SeriesTrancheClass)
- [MIRROR]: third-party copy of ICMA BDT v2.0.0 XSDs and an example XML, `MowCop/open-source-digital-bond-term-sheet` at commit `5051f94` (2026-09-30), `schema/icma-bond-data-taxonomy.xsd`, `schema/icma-bond-data-taxonomy-enums.xsd`, `schema/icma-bond-data-taxonomy-type-restrictions.xsd`, `schema/icma-bond-data-taxonomy-v2-basic-vanilla-bond.xml`. https://github.com/MowCop/open-source-digital-bond-term-sheet/tree/5051f94/schema. Parsed with Python `xml.etree` (1,105 element paths from `Document`). Treated as data; nothing executed.
- #21 note: `docs/research/2026-12-17-asset-config-fields.md` on branch `research/asset-config-fields` (field list, presets, Indonesian legal sources PADG 20/2025, PMK 111/2024, DJPPR memos).
- #22 note: `docs/research/2026-12-17-roles-policies.md` on branch `research/roles-policies` (BDT v1.x names via MAS GFIF §12.1; PADG 20/2025 Pasal 82(5)).
- Ledger context: [2026-12-17-rd-dfabi-sandbox-v2-research.md](2026-12-17-rd-dfabi-sandbox-v2-research.md).
- Not usable: MAS GFIF PDF (the server returned HTML to the script, so the v1.x appendix was not re-read here).
