# Roles and policy parameters per Asset Template: best practice

Date: 2026-12-17. Ticket: [#22](https://github.com/radityaaa43/RD-v2/issues/22). Status: research input for the v2 spec. Nothing here was run against the cluster.

**Scope.** This note covers the roles and policy parameters that the **Cash Token** and **Fixed Income Bond** Asset Templates should expose, based on published practice. It does not decide where each policy is enforced (that is [#8](https://github.com/radityaaa43/RD-v2/issues/8)). It does not list deploy fields or the ledger unit scale (that is [#21](https://github.com/radityaaa43/RD-v2/issues/21), note [2026-12-17-asset-config-fields.md](https://github.com/radityaaa43/RD-v2/blob/research/asset-config-fields/docs/research/2026-12-17-asset-config-fields.md), cited below as **#21 note**). This note builds on #21 note §6 ("Handed to #22") and does not repeat it.

Conventions: "Source" cells cite primary documents; keys resolve in [Sources](#sources). *(inference)* marks my reasoning, not a source statement. `?` marks an unverified point. "Repo" means `Rupiah-Digital-Eksplorasi` at `ed4122a`, paths under `platforms/besu-paladin/`.

## Answer

1. **Roles.** The sources agree that a tokenised asset needs explicitly named roles, each with its own entitlements on the contract ([GFIF] Principle 6 "Powers"; [ERC-3643] Owner and Agent; [HKMA-BT] ¶5; [Garuda-PoC] §2.3). Sources name the same set of roles: issuer, tokenisation agent (Tokenization Operator), registrar/CSD, cash-token issuer, policy setter (regulator), membership administrator, paying agent, calculation agent, custodian, auction participant, holder, observer and auditor. In the sandbox, **BI holds every servicing and control role**. Banks hold only participant roles: auction participant, holder and requester of RD Issuance or RD Redemption. That matches the closest public analogues. HKMA's CMU acted as both "Tokenisation Registrar" and "Cash Token Manager" ([HKMA-BT] ¶6). BI is SBN's auction agent, registrar and paying agent today ([PMK111-sum]; [PBI-10/13] Pasal 7).
2. **Cash Token policy set.** Use Proyek Garuda's list: six BI limits (total circulation, per-issuance, per-redemption, per-transfer, maximum and minimum participant balance) plus participant self-limits. Add participant onboarding, offboarding, freeze and unfreeze, operating hours, and mint only by BI against confirmed RTGS funding ([Garuda-PoC] §3.1.2; [BI-CP] §3.1.2). Token-wide pause and forced transfer come from security-token standards ([ERC-3643]). No Garuda source asks for them on cash `?`.
3. **Fixed Income Bond policy set.** Use eligibility (primary and secondary) and transfer restrictions; a minimum bid and its increments; a supply cap per tranche; a business-day calendar; freeze per Wallet and pause per Series; a Record Date offset; a Maturity lock; and an optional forced transfer or recovery ([ERC-3643]; [GFIF] Principles 4, 5, 9; [PADG20]; [BI-FAQ-SBN]).
4. **SRBI and SBN differ in role binding and policy values, not in template shape.** The economic terms are in #21 note §2.5. On the policy side, the presets differ in three ways. SBN has a separate legal Issuer (the Government, with BI as Tokenization Operator). Primary eligibility differs: monetary-operation banks for SRBI, Dealer Utama for SBN. The Record Date differs: 1 business day before maturity for SRBI ([PADG20] Pasal 82(4)) and 2 business days before each coupon for SBN ([BI-FAQ-SBN] Q6). Both settle redemption against BI-SSSS holdings.
5. **Where the sources differ:** forced transfer (mandatory, optional or legally conditional), freeze granularity (per address and partial amount, or per participant node), Record Date mechanics (transfer freeze window or balance snapshot), who deploys the token, and whether a paying agent or the contract pays coupons. See §4.

## 1. Roles (a)

Lifecycle actions use the ticket's verbs: deploy, mint, burn, freeze, pause, change terms, set Record Date, pay coupon, redeem, retire. "Approve" means the role must consent but does not submit the action.

| Role | Responsibility | Lifecycle actions allowed | Sandbox holder | Source |
|---|---|---|---|---|
| **Issuer** (legal) | Owes the obligation. Appoints agents. Approves terms and their changes. | approve: deploy, change terms, retire. By itself it does not mint (glossary). | BI for RD and SRBI. Government for SBN: not an Organization, so no node and no Signing Identity *(inference)*. | ERC-3643 "Owner (token issuer)" appoints Agents [ERC-3643]; Promissa promisor "approves issuance, encashment, updates and archiving" [Promissa] §5.3; [GFIF] Principle 1; Issuer vs Minting Wallet [glossary](../../GLOSSARY.md) |
| **Tokenization Operator** (tokenisation agent, issuer agent, platform manager) | Creates and services the token for the Issuer. Submits lifecycle instructions. | deploy, mint (through the Minting Wallet), burn, set Record Date, trigger coupon and redemption, retire; change terms only with Issuer approval | BI (for SBN on the Government's behalf) | GFIF lists "tokenisation agent" among the roles [GFIF] P6. HKMA Issuer Agent submits and authorises instructions "on behalf of the Government" [HKMA-BT] ¶40. SG-FORGE was "Registrar, Fiscal Agent, Settlement Agent and Platform Manager" [EIB-2021]. |
| **Registrar / CSD** | Keeps the legally binding register. Originates the security contracts. Approves participant onboarding. Approves transfers in primary settlement. | deploy (originate), mint into the issuance account, approve transfers, freeze | BI (BI-SSSS is the SRBI and SBN register today) | CMU "in its capacity as the 'Tokenisation Registrar'… originated the smart contracts" and approved onboarding [HKMA-BT] ¶5-7. BI keeps book-entry ownership, and "Catatan kepemilikan SBN di BI-SSSS merupakan bukti kepemilikan yang sah" [PBI-10/13] Pasal 7, 9. SRBI securities are administered in BI-SSSS [SRBI-FAQ] Q7. |
| **Cash-token issuer** (Cash Token Manager, KDR) | Sole minter and burner of the settlement asset, only against central-bank funding | deploy (cash), mint, burn | BI (Minting Wallet) | Garuda KDR node is "responsible for the creation, issuance, redemption, and destruction" [Garuda-PoC] §2.3. KDR is "pintu tunggal" for RD supply and is operated by BI [BI-CP] §3.1.2. CMU mints cash tokens after funds reach its RTGS account [HKMA-BT] ¶7. Central banks "are the only entities that may issue tokenised reserves" [Agora]. |
| **Policy setter** (regulator) | Sets and changes policy parameters (limits, hours, eligible use cases) | change policy parameters; pause *(inference)*; no transfers | BI | Garuda Regulator Node "determines the rules and policies… and oversees smart contract management". BI sets limits "through regulator node" [Garuda-PoC] §2.3, §3.1.2.1. SNB "defines the conditions for the settlement… (e.g. settlement hours and use cases)" [SNB-Helvetia]. |
| **Membership administrator** | Onboards, freezes, unfreezes and offboards participants. Keeps the eligibility list. | freeze, unfreeze; add or remove eligible Wallets | BI | Garuda Administrator Node: on-boarding, freeze ("stop funds from entering and exiting participant nodes"), unfreeze, off-boarding. BI "has the final authority over who can participate" [Garuda-PoC] §3.1.2.2. ERC-3643 Agent: `setAddressFrozen`, `freezePartialTokens`, identity registry [ERC-3643]. |
| **Paying agent** | Pays coupon and principal from the issuer's funds to holders of record | pay coupon, redeem (payment leg) | BI | BI is "agen pembayar bunga (kupon)/imbalan dan pokok" for SBN [PBI-10/13] Pasal 7(1)b, 16, and the payment agent under [PMK111-sum]. SRBI: BI redeems its own paper [PADG20] Pasal 82. HKMA appointed a CMU lodging and paying agent [HKMA-BT] ¶40. Commerzbank was "paying and issuer agent" for the World Bank's SDX bond [WB-2024]. Promissa central bank "confirms custody and encashment" [Promissa] §5.3. |
| **Calculation agent** | Computes coupon amounts and Entitlements | none on the ledger (supplies amounts to pay coupon and redeem) | BI, or the app or contract on BI's behalf *(inference)* | The BDT has a Calculation Agent party field (seen in the GFIF snapshot [GFIF] §12.1.2; v2.1 name → #25). GFIF notes that smart contracts "could alert the issuer and paying agent with the terms and calculated payment" [GFIF] p.24. Genesis computes coupons with a contingent-claims library [Genesis-3] §2.3.5. |
| **Custodian** | Holds securities for investors | holds and transfers on clients' behalf | Out of scope (no sub-custody, map #1). Repo `BondTracker._custodian` is BI's own distribution Wallet, not a third-party custodian *(inference from* `BondTracker.sol:104-120`*)*. | HKMA custodians [HKMA-2023]; Venus "on-chain custodian and account keeper" [EIB-2022]; Promissa central bank as custodian [Promissa] §5.3 |
| **Auction participant** (primary dealer) | Bids in the Auction and settles its Award | settle Primary Award (DvP); no servicing actions | Banks A, B, C | SRBI bids come from "Peserta Operasi Moneter Konvensional" directly or through an intermediary [PADG20] Pasal 74. SBN participants are the Dealer Utama, LPS and BI [DJPPR-plan]. |
| **Holder** (wholesale participant) | Holds and transfers the asset. Requests RD Issuance and RD Redemption. | transfer, lock for DvP; request conversion | Banks A-C; BI's own Wallets | "Bank Indonesia akan menunjuk pihak yang berstatus sebagai wholesaler" [BI-CP] §3.1.1. HKMA platform participants each have an assigned "role and the functionalities available to it" [HKMA-BT] ¶5. |
| **Observer / supervisor** | Sees all activity without transacting | read only | BI | Garuda Observer Node "collects and supervises all transaction activity data… without active participation". It "can only be owned and operated by Bank Indonesia" [Garuda-PoC] §2.3, §3.1.3. |
| **Auditor / code reviewer** | Independently reviews contracts and records | read only | none assigned. A read-only BI role is an option `?`. | bond-i: Microsoft as "independent code reviewer" [CBA-bond-i]. GFIF asks for standard smart-contract audits [GFIF] P6. |
| **Notary** (Paladin Noto) | Technical endorser of every Noto operation. No source treats it as a business role. | endorses all; notary-gated UUPS upgrade | BI's node (map #1; [#3](https://github.com/radityaaa43/RD-v2/issues/3)) | #21 note §6. Keep it distinct from Business Roles *(inference)*. |

ERC-3643 compresses all servicing into two keys: the **Owner**, who appoints Agents, and **Agents**, who mint, burn, freeze, pause, force transfers and recover ([ERC-3643], "Agent Role Interface"). The table above is finer-grained because the bond and CBDC pilots split those powers across institutions. The template can still map each row onto Owner or Agent *(inference)*.

**Approval pattern.** Changing terms takes more than one party in the pilots. A Promissa update made by the custodian "must be approved by the MoF and acknowledged by the MDB" ([Promissa] §6.1). In HKMA's primary settlement the Issuer, the syndicate banks and the CMU each approve instructions ([HKMA-BT] ¶7, Figure 2). For SBN in the sandbox this means a Government approval that no Organization can give. See Open questions.

## 2. Policy parameters per template (b)

Scope values: **T** = template rule (same for every Product), **P** = Product, **S** = Series, **W** = Wallet, **O** = Organization. "Changeable" means without redeploy.

### 2.1 Cash Token (RD)

| Parameter | Meaning | Typical values | Scope | Changeable after deploy? | Source | Repo today |
|---|---|---|---|---|---|---|
| Minting authority | Only this Wallet may mint or burn | BI's Minting Wallet | T | no (fixed at deploy) | Garuda KDR [Garuda-PoC] §2.3; [Agora]; CMU [HKMA-BT] ¶6-7 | tracker deployer = notary (#21 note §6) |
| Mint precondition | Mint only after the RTGS funding is confirmed. Burn credits the Giro Account. | Giro → technical account in BI-RTGS | T | no | "dilakukan melalui pemindahan dana dari rekening giro peserta ke rekening teknis Rupiah Digital di Sistem BI-RTGS" [BI-CP] §2, §3.1.2; [HKMA-BT] ¶7 | — |
| Participant eligibility | Who may hold RD | BI-appointed wholesalers. Comparable: sight-deposit account plus RTGS admission plus platform onboarding plus contract. | T (rule) + W (list) | yes (onboard and offboard) | [BI-CP] §3.1.1; [Garuda-PoC] §3.1.2.2; [SNB-Helvetia]; holders must have a reserve account [Agora] | OPA `participants`; the RD tracker has no whitelist ([prior note] §1) |
| Total circulation limit | Cap on RD outstanding | BI-set | P | yes (BI) | Garuda limit 1 [Garuda-PoC] §3.1.2.1 | OPA `max_supply` (`network/opa/README.md:39`) |
| Per-issuance limit | Maximum Giro → RD conversion per request per participant | BI-set | P (+W) | yes | Garuda limit 2 | OPA `max_mint_per_tx` (per transaction, not per participant) |
| Per-redemption limit | Maximum RD → Giro conversion per request per participant | BI-set | P (+W) | yes | Garuda limit 3 | burn ≤ `max_mint_per_tx` (README:38) |
| Transfer limit | Maximum RD per inter-participant transfer | BI-set | P | yes | Garuda limit 4 | OPA `max_per_tx` |
| Maximum participant balance | Holding cap against concentration | BI-set | P (+W) | yes | Garuda limit 5: aims to "prevent the concentration of the Rupiah Digital ownership" | OPA `max_balance` |
| Minimum participant balance | Floor a participant must hold | BI-set | P (+W) | yes | Garuda limit 6 | OPA `min_balance` |
| Participant self-limits | A bank's own maximum and minimum balance, within BI's. Breaching it triggers auto-redemption or auto-issuance, with a buffer. | bank-set | W | yes (by the bank) | [Garuda-PoC] §3.1.2.1 | bank `max_per_tx`, `daily_limit`, "never looser than BI" (README:35) |
| Daily limit | Cumulative outflow per day | bank-set | W/O | yes | no external source found `?` | bank `daily_limit` |
| Counterparty list | Banks a participant may pay | bank-set | O | yes | no external source found `?` | bank `counterparties` |
| Operating hours and holidays | When conversion and transfer run | "24/7 ataupun pada jam operasional yang ditetapkan"; SNB sets settlement hours | P | yes | [BI-CP] §3.1.2; [SNB-Helvetia] | OPA `hours`, `holidays` |
| Freeze participant | Stop funds entering and leaving a participant | on/off | O (Garuda) or W/partial amount (ERC-3643) | yes | [Garuda-PoC] §3.1.2.2; [ERC-3643] `setAddressFrozen`, `freezePartialTokens` | OPA `frozen`, per node: "freezing `bankC@node4` freezes every `*@node4`" (README:36) |
| Pause token | Halt every transfer of the Product | on/off | P | yes | ERC-3643 "MUST have the possibility to pause the token". Garuda does not mention it `?`. | none (closing `hours` acts as one *(inference)*) |
| Forced transfer / recovery | Move funds without the holder's signature (lost key, legal order) | disabled for cash by default *(inference)* | P (enable flag) | ERC-1644: may only be switched off, never back on | [ERC-3643] `forcedTransfer`, `recoveryAddress`; [ERC-1644] `isControllable` | none (`transferFrom` and `burnFrom` are denied, README:38) |

Garuda says the limit feature "is parameterized to allow adjustments as needed". It also says BI "has not yet committed to implementing this feature" ([Garuda-PoC] §3.1.2.1). Treat the six limits as tested practice, not as BI policy.

### 2.2 Fixed Income Bond (SRBI, SBN)

| Parameter | Meaning | Typical values | Scope | Changeable after deploy? | Source | Repo today |
|---|---|---|---|---|---|---|
| Primary eligibility | Who may receive an Award | SRBI: conventional monetary-operation banks. SBN: Dealer Utama, LPS, BI. | P (rule) + W (list) | yes | [PADG20] Pasal 74; [DJPPR-plan] | `InvestorList` (custodian-owned, checks only `to`; #21 note §6) |
| Secondary eligibility | Who may hold and receive after the Primary Award | SRBI: residents and non-residents. Sandbox: wholesale banks only (map #1). | P | yes | [PBI-9/2023] Pasal 35A f; ERC-3643 `isVerified` on every receiver | same `InvestorList` |
| Transfer restrictions | Selling restrictions coded into the token | jurisdiction or investor-type rules | P/S | yes (compliance modules can be added or removed) | GFIF: restrictions "must be duly reflected in the functionalities of the smart contract" [GFIF] P4. The BDT carries selling restrictions as data (GFIF snapshot [GFIF] §12.1.3; v2.1 name → #25). [ERC-3643] Compliance `canTransfer`. | none |
| Holding cap | Maximum units per holder, or maximum number of holders | e.g. "maximum amount of tokens per investor" | S | yes | [ERC-3643] Compliance. No SRBI or SBN source sets one `?`. | none |
| Minimum bid and increment | Smallest nominal per bid, and the step above it | SRBI: Rp1,000,000,000 then multiples of Rp100,000,000. SBN: PMK 168/2019 not read `?`. | P | yes (by regulation) | [PADG20] Pasal 75(2) | `minimumDenomination` per round (`BondTracker.sol:122-139`) |
| Transfer denomination | Smallest transferable unit and multiple | SRBI and SBN unit Rp1,000,000 (#21 note §2.5); BDT v2.1 field names → #25 | P | no | #21 note §2.5 | per-round check only on sales |
| Non-competitive allocation cap | Share of an Auction awarded at the weighted-average yield | SBN: at most 30% (FR) and up to 99% (SPN) of competitive wins in the cited plan | S (per Auction) | per Auction | [DJPPR-plan] | Mock D-ETP |
| Supply cap | Maximum units per tranche | "total issuance amount (the cap) will be encoded in the token". ERC-1594 `isIssuable` is one-way. | S, per tranche (SRBI and SBN reopen) | raise only by reopening *(inference)* | ICMA third-party proposals p.19 [ICMA-3P]; [ERC-1594] | `_availableUnitsPrivate` per round |
| Business-day calendar and convention | Rolls payment and record dates | Indonesian business days. SRBI: a maturity on a holiday moves to the next business day with no extra discount. | P | yes (calendar data) | [PADG20] Pasal 82(5) | OPA `holidays` |
| Trading hours | When the Series may move | per token | P/S | yes | no bond-specific source `?`; Garuda/SNB for cash | OPA `hours` per token |
| Freeze (Wallet) | Block one holder | on/off; partial amount | W | yes | [ERC-3643]; GFIF requires disclosing "the possibility for the freezing or cancellation of the Tokens" [GFIF] P9 | OPA `frozen` per node |
| Pause (Series) | Halt the whole Series | on/off | S | yes | [ERC-3643] `pause`; so\|bond status `Frozen` [ICMA-3P] p.13 | none |
| Record Date offset | Business days before a payment date on which holdings are fixed | SBN coupon: 2 business days. SRBI redemption: 1 business day. | P (offset) + S (dates) | offset no; dates follow the schedule | [BI-FAQ-SBN] Q6 (citing PADG 20/4/PADG/2018); [PADG20] Pasal 82(4) | none |
| Record Date transfer window | What happens to transfers between the Record Date and the payment date | freeze, or settle after the payment date, or snapshot instead | P | no | Retail SBN practice: settlements in the window "akan mundur ke tanggal pembayaran Kupon" [BCA-RIPLAY] (bank document, ORI/SR, not FR `?`). Snapshot alternative: so\|bond `CouponSnapshotManagementPackage` [ICMA-3P] p.13. | none |
| Maturity lock | No transfers once the Series reaches Maturity; only Redemption | automatic at the maturity date, or set by the operator | S | one-way | Glossary **Maturity**. Genesis: "At redemption, the bond is taken out of circulation" [Genesis-3] §2.3.5. so\|bond status `Repaid` [ICMA-3P]. | status enum stops at `ACTIVE` (`BondTracker.sol:24-30`) |
| Forced transfer / recovery | Move or cancel units without the holder's signature | allowed only per the terms and the law (lost keys, sanctions) | P (enable flag) | one-way off (ERC-1644) | [GFIF] P5 "power of disposal", P7 "lost or stolen securities"; [ERC-3643]; [ERC-1644] | none |
| Retirement | Remove a fully redeemed Series | after the last Redemption | S | one-way | Promissa archiving needs promisor approval [Promissa] §6.1 | none |

Out of scope per map #1, so not parameterised: early redemption and buyback, pledging (SRBI cannot be transferred while pledged, #21 note §6), call, put and amortisation.

## 3. Generic Fixed Income Bond parameters and the SRBI / SBN presets (c)

The economic discriminators and their values are in #21 note §2.5: pricing type, coupon frequency, day count, discount convention, face value and tenor. By decision on #22, bond fields follow **ICMA BDT v2.1**. Mapping these fields to BDT names is ticket [#25](https://github.com/radityaaa43/RD-v2/issues/25), so this note does not map them. The template stays generic if it accepts pricing ∈ {discount, fixed coupon}, a frequency, a day count and a calendar, and keeps call, put and amortisation off *(inference)*. The role and policy presets are new here:

| Parameter | SRBI | SBN (FR model) | Source |
|---|---|---|---|
| Issuer (legal) | BI | Government of Indonesia | #21 note §2.5 |
| Tokenization Operator | BI (same party as the Issuer) | BI | glossary; map #1 |
| Registrar | BI (BI-SSSS) | BI (BI-SSSS) | [SRBI-FAQ] Q7; [PBI-10/13] Pasal 7 |
| Paying agent | BI | BI, from the Government's account | [PADG20] Pasal 82(6); [PBI-10/13] Pasal 16; [PMK111-sum] |
| Primary eligibility | Peserta Operasi Moneter Konvensional (banks), directly or through an intermediary | Dealer Utama, LPS, BI | [PADG20] Pasal 74; [DJPPR-plan] |
| Minimum bid / increment | Rp1bn / Rp100m | `?` (PMK 168/PMK.08/2019 not read) | [PADG20] Pasal 75(2) |
| Settlement of the Award | DvP, gross, at most 1 business day after the result | auction T+2 (Tuesday auction, Thursday settlement) | [PADG20] Pasal 80(4); [SRBI-FAQ] Q7; [DJPPR-plan] |
| Coupon Record Date | n/a | 2 business days before each coupon date | [BI-FAQ-SBN] Q6. This upgrades the `?` in #21 note §2.5, which relied on ORI: the BI FAQ covers all SBN. |
| Redemption Record Date | 1 business day before maturity | `?` (the BI FAQ speaks only of coupon) | [PADG20] Pasal 82(4). This resolves #21 note open point "Record date for SRBI redemption". |
| Holiday rule at maturity | next business day, no extra discount | next business day, no extra coupon (ORI source, `?` for FR) | [PADG20] Pasal 82(5); [BCA-RIPLAY] |
| Coupon frequency | none | semi-annual (FR) | [BI-FAQ-SBN] Q4 |
| Secondary holders | residents and non-residents (sandbox: banks) | per T&C (sandbox: banks) | [PBI-9/2023] Pasal 35A f; #21 note §6 |
| Approvals for a term change | BI alone *(inference)* | the Government approves, and BI submits *(inference, modeled on* [Promissa] *and* [HKMA-BT]*)* | — |

## 4. Best practice: agreement and differences (d)

**The sources agree:**
1. **Named roles with explicit entitlements** on the contract ([GFIF] P6; [ERC-3643]; [HKMA-BT] ¶5; [Garuda-PoC] §2.3; [Promissa] §5.3; Tokeny maps BDT roles onto ERC-3643 permissions in [ICMA-3P] p.18).
2. **Only the central bank mints and burns cash, and only against RTGS funding** ([Garuda-PoC]; [BI-CP]; [HKMA-BT] ¶7; [Agora]; [SNB-Helvetia]; the EIB 2021 flow, where the central bank mints CBDC against an escrow account [EIB-ECB-2022]).
3. **Permissioned holders.** An authority onboards and offboards them ([Garuda-PoC] §3.1.2.2; [HKMA-BT] ¶5; [SNB-Helvetia]; [ERC-3643] identity registry). GFIF accepts Issuer whitelists ([GFIF] P5).
4. **Freeze and pause exist and are disclosed to holders** ([ERC-3643]; [Garuda-PoC]; [GFIF] P9).
5. **Policies are parameters, changed without redeploy** ([Garuda-PoC] "parameterized"; ERC-3643 `setCompliance` and modules; GFIF asks for timestamped history of any update [GFIF] P8).
6. **Two-tier limits.** The authority sets the ceiling. A participant may set a tighter limit, never a looser one ([Garuda-PoC] §3.1.2.1; the repo OPA rule "never looser than BI" matches).
7. **Changing terms takes several parties** ([Promissa] §6.1; [HKMA-BT] ¶7).

**The sources differ:**
1. **Forced transfer.** ERC-3643: "MUST be able to force transfers". ERC-1644: optional, with `isControllable`, and once false it stays false. GFIF: only "in line with the terms and conditions… and any applicable laws". Garuda and HKMA say nothing.
2. **Freeze granularity.** ERC-3643 freezes per address and per partial amount. Garuda freezes a participant (node). The repo freezes per node. Glossary Wallets are per business function, so freezing one Wallet and freezing the Organization are different powers *(inference)*.
3. **Record Date mechanics.** Indonesian practice fixes holdings at a record date, and retail practice pushes settlements to after the payment date ([BI-FAQ-SBN]; [BCA-RIPLAY]). so|bond takes balance snapshots instead and never freezes ([ICMA-3P] p.13).
4. **Who deploys.** The Issuer or its manager, or the CSD ([ICMA-3P] p.19, both offered). The registrar ([HKMA-BT] ¶6). A platform manager ([EIB-2021]).
5. **Coupon payment.** A paying agent signs computed distributions ([ICMA-3P] p.19; [HKMA-BT] ¶40). The issuer pays directly ([Genesis-3] §2.3.5). The contract pays automatically ([GFIF] p.31, p.40).
6. **Where limits sit.** Garuda put BI's limits in smart contracts and participant limits in each participant's app ([Garuda-PoC] §3.1.2.1). The choice for v2 belongs to #8. It is reported here only.
7. **Standard maturity.** ERC-3643 is Final ([ERC-3643]). The ERC-1400 family (1400, 1594, 1643, 1644) never progressed beyond GitHub issues, all now closed ([ERC-1400]). Use them as design references only.

## 5. Existing repo policy against the parameter set

Read only, for comparison (paths under `platforms/besu-paladin/`):
- **Present:** caps per transaction and per mint, hours, holidays, freeze per node, bank counterparties, daily limit, balance floor and ceiling, supply cap (`network/opa/README.md:35-39`); mint only to the custodian, the round's available units, the denomination check (`noto-pente/contracts/src/BondTracker.sol:223-260`); issuer-only `setActive` and custodian-only distribution control (`BondTracker.sol:99-176`).
- **Missing compared with the sources:** freeze per Wallet or partial amount; pause per Series; Record Date; Maturity status; forced transfer or recovery; a secondary-holder check on the sender (`InvestorList` checks only `to`); an auditor or observer role. The Minting Wallet is whoever deployed the tracker (#21 note §6). Where these should be enforced is #8's question.

## Open questions (may need tickets)

1. **SBN Issuer approvals.** The Government is not an Organization. Who gives the Issuer approvals that the pilots require for term changes and retirement: a BI-held simulated role, or none?
2. **Freeze granularity.** Freeze per Wallet, per Organization, or both? The repo freezes per node. Garuda freezes per participant. ERC-3643 freezes per address and partial amount.
3. **Forced transfer and recovery.** Are they in scope for the sandbox, and which Noto operation would carry them? `transferFrom` and `burnFrom` are denied at the gateway today (README:38). Whether Noto hooks mode can do a notary-initiated move: `?`.
4. **Record Date mechanics on Noto:** a transfer freeze window, or a snapshot of the private `BondTracker` mirror? This touches #8 and the coupon flow.
5. **Observer and auditor visibility under Paladin privacy.** Garuda's observer receives copies of every transaction. In Noto + Pente, seeing every movement requires membership in the hook group ([prior note] §1), and that membership adds a node that must be up to endorse.
6. **SBN minimum bid and increments.** PMK 168/PMK.08/2019 was not read.

## Sources

Standards and frameworks:
- [ERC-3643]: https://eips.ethereum.org/EIPS/eip-3643 (status Final). Text read from https://raw.githubusercontent.com/ethereum/ERCs/master/ERCS/erc-3643.md: Specification requirements, "Agent Role Interface", Token interface, Compliance interface.
- [ERC-1400]: https://github.com/ethereum/EIPs/issues/1411 (closed issue). [ERC-1594]: https://github.com/ethereum/EIPs/issues/1594 (`isIssuable`, `canTransfer`). [ERC-1644]: https://github.com/ethereum/EIPs/issues/1644 (`controllerTransfer`, `controllerRedeem`, `isControllable`). ERC-1643: https://github.com/ethereum/EIPs/issues/1643.
- [GFIF]: MAS, Guardian Fixed Income Framework (Nov 2024), https://www.mas.gov.sg/-/media/mas-media-library/development/fintech/guardian/guardian-fixed-income-framework.pdf. Design principles 1-9 on pp.42-47; BDT appendix §12.1 on pp.68-71; asset servicing pp.23-25.
- [ICMA-3P]: ICMA, Summary of third-party proposals for integrating ICMA's BDT in token frameworks and DLT platforms (GFIF addendum), https://www.icmagroup.org/assets/Summary-of-third-party-proposals-for-integrating-ICMAs-Bond-Data-Taxonomy-in-token-frameworks-and-DLT-platforms-complementing-section-6-Data-Model-of-GFIF.pdf. The UBS/CMTAT, FeverTokens so|bond and Tokeny ERC-3643 proposals are third-party content that ICMA published.
- ICMA BDT FAQ (Apr 2026), https://www.icmagroup.org/assets/documents/Regulatory/FinTech/Bond-data-taxonomy/ICMA-Bond-Data-Taxonomy-FAQs-April-2026-280426.pdf: v2.0 has over 300 fields; DLT fields in §7.1. The sandbox follows **BDT v2.1** (decision on #22). The v2.x reference sheet and XSDs sit behind a registration form and were **not read**, and I did not see v2.1 itself `?`. The two BDT party fields mentioned above (Calculation Agent, selling restrictions) were seen only in the GFIF appendix's older snapshot. Their v2.1 names and the full field mapping belong to #25.

Central-bank and public-sector projects:
- [Garuda-PoC]: Bank Indonesia, Project Garuda Proof of Concept Report (Dec 2024), https://www.bi.go.id/en/rupiah/digital-rupiah/Documents/Laporan_POC_Proyek_Garuda_EN.pdf. §2.3 roles (pp.6-7); §3.1.2 limits and administration (pp.11-12); §3.1.3 supervision (p.12).
- [BI-CP]: Bank Indonesia, Consultative Paper w-Rupiah Digital (Jan 2023, Indonesian edition), https://www.bi.go.id/id/rupiah/digital-rupiah/Documents/Consultative_Paper_Rupiah_Digital_BI.pdf. §2 (p.7), §3.1.1 (pp.8-9), §3.1.2 (p.11).
- [Promissa]: BIS Innovation Hub, Project Promissa final report (Apr 2025), https://www.bis.org/publications/project-promissa-tokenisation-promissory-notes.pdf. §5.3 roles, §6.1 flows.
- [Genesis-3]: BIS/HKMA, Project Genesis Report 3, https://www.bis.org/publications/project-genesis-prototype-digital-platforms-green-bond-tokenisation-report-3.pdf. §2.3.2, §2.3.5.
- [Agora]: BIS Innovation Hub, Project Agorá report, https://www.bis.org/publications/project-agora-shared-programmable-platform-wholesale-cross-border-payments.pdf (roles of central and commercial banks).
- [SNB-Helvetia]: SNB, Questions and answers on Project Helvetia, https://www.snb.ch/en/services-events/digital-services/faq-overview/qas_helvetia. Also https://www.bis.org/project/helvetia.
- [HKMA-2023]: HKMA, HKSAR Government's Inaugural Tokenised Green Bond Offering (16 Feb 2023), https://www.hkma.gov.hk/eng/news-and-media/press-releases/2023/02/20230216-3/.
- [HKMA-BT]: HKMA, Bond Tokenisation in Hong Kong (Aug 2023), https://www.hkma.gov.hk/media/eng/doc/key-information/press-release/2023/20230824e3a1.pdf. ¶5-7, ¶39-40.
- [EIB-2021]: EIB press release 2021-141, https://www.eib.org/en/press/all/2021-141-european-investment-bank-eib-issues-its-first-ever-digital-bond-on-a-public-blockchain. [EIB-2022]: EIB press release 2022-448 (Project Venus), https://www.eib.org/en/press/all/2022-448-eib-innovates-further-with-project-venus-the-first-euro-denominated-digital-bond-on-a-private-blockchain. [EIB-ECB-2022]: EIB/SG-FORGE slides to the ECB OMG (Sep 2022), https://www.ecb.europa.eu/paym/groups/pdf/omg/2022/220922/Item_2%20_Digital_Innovation_in_Capital_Markets.en.pdf.
- [WB-2024]: World Bank press release, 15 May 2024, https://www.worldbank.org/en/news/press-release/2024/05/15/world-bank-partners-with-swiss-national-bank-and-six-digital-exchange-to-advance-digitalization-in-capital-markets.
- [CBA-bond-i]: CBA newsroom, 24 Aug 2018, https://www.commbank.com.au/guidance/newsroom/cba-helps-world-bank-raise-a-110-million-with-launch-of--bond-i--201808.html (an arranger's statement, not the World Bank's own).

Indonesian rules:
- [PADG20]: PADG No. 20 Tahun 2025 tentang Operasi Moneter Rupiah, https://www.bi.go.id/id/publikasi/peraturan/Documents/PADG_202025.pdf. SRBI at Pasal 74, 75(2), 80(4), 82(4)-(6).
- [PBI-9/2023]: PBI No. 9 Tahun 2023, https://www.bi.go.id/id/publikasi/peraturan/Documents/PBI_092023.pdf, Pasal 35A.
- [SRBI-FAQ]: BI Press Release 25/233/DKom Appendix 1, https://www.bi.go.id/en/publikasi/ruang-media/news-release/Documents/Lampiran_1_sp_2523323_SRBI.pdf.
- [BI-FAQ-SBN]: BI, FAQ Pembayaran Kupon/Bunga/Imbalan dan Pokok SBN, https://www.bi.go.id/id/fungsi-utama/sistem-pembayaran/nilai-besar/bi-ssss/Documents/FAQ_Pembayaran-Kupon-Bunga-Imbalan-dan-Pokok-SBN.pdf. Q4 frequencies; Q6 record date = "2 hari kerja sebelum tanggal jatuh tempo pembayaran kupon", citing PADG 20/4/PADG/2018 as amended by 20/24/PADG/2018.
- [PBI-10/13]: PBI No. 10/13/PBI/2008 tentang Lelang dan Penatausahaan SBN, https://peraturan.bpk.go.id/Download/127854/Peraturan%20BI%20No.%2010-13-PBI-2008.pdf. Pasal 7, 9, 16. Whether it is still in force was not checked `?`. [PMK111-sum] confirms the same BI roles.
- [PMK111-sum]: JDIH Kemenkeu summary of PMK 111/2024, https://jdih.kemenkeu.go.id/dok/pmk-111-tahun-2024/summary ("Bank Indonesia bertugas sebagai agen lelang, pelaksana pembayaran bunga dan pokok, serta pencatatan kepemilikan, kliring, dan setelmen SUN").
- [DJPPR-plan]: DJPPR, Rencana Lelang SUN 13 Oktober 2026, https://djppr.kemenkeu.go.id/rencanalelangsuratutangnegarapadahariselasa,tanggal13oktober2026 (participants, non-competitive caps, Rp1,000,000 unit, T+2).
- [BCA-RIPLAY]: BCA, RIPLAY ORI & SR (Dec 2024), https://www.bca.co.id/-/media/Files/obligasi/RIPLAY/20241231-riplay-ori-sr-ver2. A bank product sheet, secondary; retail series only.

Repo and prior notes: [prior note] = [2026-12-17-rd-dfabi-sandbox-v2-research.md](2026-12-17-rd-dfabi-sandbox-v2-research.md); #21 note (link in Scope); `Rupiah-Digital-Eksplorasi` at `ed4122a`: `platforms/besu-paladin/network/opa/README.md`, `seeds/bi.json`, `seeds/bank-a.json`, `noto-pente/contracts/src/BondTracker.sol`.
