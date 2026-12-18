# RD & DFABI Sandbox

A non-production sandbox where BI and three banks issue, settle and service Rupiah Digital and digital financial assets on a shared ledger, each organization running its own stack.

## Assets

**RD (Rupiah Digital)**:
The **Settlement Asset** of the sandbox: digital rupiah that BI issues and redeems.
_Avoid_: cash token, digital cash

**Settlement Asset**:
The asset that pays for a **DFABI** in a **DvP** or a **Coupon Payment**. In this sandbox it is always **RD**.

**DFABI**:
A digital financial asset of one **Series** of a bond **Product**, settled in **RD**.
_Avoid_: bond token, security token

**Asset Class**:
The top-level kind of asset BI can create: **Cash** or **Bond**. Each class has its own **Asset Templates**.
_Avoid_: asset type, token type

**Asset Template**:
The configurable shape of an **Asset Class**: which parameters, roles and policies an asset of that class takes. Cash has the **Cash Token** template; Bond has the **Fixed Income Bond** template.
_Avoid_: product, instrument

**Cash Token**:
The **Asset Template** for cash: a token minted only against confirmed funding and redeemed back to it, with no interest or maturity.

**Fixed Income Bond**:
The **Asset Template** for every bond: parameterized by pricing (discount or coupon), cash-flow schedule and lifecycle, so new bond **Products** need configuration, not new design.

**Product**:
A BI-defined configuration of an **Asset Template**: default terms, eligibility, lifecycle and settlement options, and the **Contract Modules** it uses. New Products need no code while their behavior is covered by existing modules. **SRBI** and **SBN** are the first bond Products; **RD** is the Product of the **Cash Token** template.
_Avoid_: template, instrument type

**Contract Module**:
A reusable, versioned, approved smart contract implementation that provides a defined set of business behaviors and policy enforcement for compatible **Products**, such as the Discount Module or the Fixed Coupon Module.
_Avoid_: contract template

**Asset Instance**:
The deployed ledger representation of one **Series** (or of **RD**): its token, its policy binding and its contract addresses. Created when a Series is approved for the ledger, never when a Product is created.
_Avoid_: token, deployment

**SRBI**:
A **Fixed Income Bond** **Product**: discount instrument issued by BI, sold below face value, no periodic coupon, paid at face on **Maturity**.

**SBN**:
A **Fixed Income Bond** **Product**: fixed-coupon government instrument, simulated in the sandbox. BI acts as **Tokenization Operator**, not as its **Issuer**.

**Nominal**:
The face amount of a **DFABI** holding or movement, in rupiah. Holdings are counted in Nominal, not in notes.
_Avoid_: units, quantity of notes

**Portfolio**:
A bank's **DFABI** holdings across every **Series**, in **Nominal**, held in its **DFABI Holding Wallet**. A console section on a bank stack.
_Avoid_: securities account, custody

**Denomination**:
The smallest Nominal increment a **Series** may be issued, held or moved in, such as Rp1,000,000. Unit count is Nominal divided by Denomination.
_Avoid_: lot, face value per unit

**Tranche**:
One issuance into a **Series**. The first issuance is the first Tranche; each reopening adds another under the same terms, with its own approved size. Core scope has one Tranche per Series; reopening is Extended.
_Avoid_: reissue, batch

**Series**:
One issue of a bond **Product** with its own contractual terms and lifecycle, represented on the ledger by one **Asset Instance**.
_Avoid_: tranche (a tranche is a reopening within a Series)

**Tranche Reference**:
The unique reference of one **Tranche**, under which its issuance happens once.

**Compromised**:
The status of an **Asset Instance** after a security incident: no new business is allowed on it, while cancellation and the return of locked assets stay possible. Distinct from **Retirement**, which is the business end of life.
_Avoid_: retired, frozen

**Terms Manifest**:
The approved document of one terms version of an Asset Instance: for a **Series** it points to the BDT document and adds the terms the BDT cannot express; for **RD** it holds the token's metadata. The ledger refers to exactly one Terms Manifest as the version in force.
_Avoid_: terms file, metadata JSON

## Parties

**Organization**:
One of the four sandbox participants: BI, Bank BRI, Bank Mandiri, Bank BCA (ids `bi`, `bri`, `mandiri`, `bca`). The specification, ADRs and tickets call the three banks Bank A, Bank B and Bank C: Bank A is Bank BRI, Bank B is Bank Mandiri, Bank C is Bank BCA.
_Avoid_: tenant, node (a node is infrastructure an Organization runs)

**User**:
A person who acts for an **Organization** in the sandbox under one or more **Business Roles**.

**Business Role**:
What a **User** may do for its **Organization**, such as approve an **Award** or request an **RD Issuance**.

**Wallet**:
A ledger account an **Organization** holds **RD** or **DFABI** in, kept for one business function. An Organization may hold several.
_Avoid_: account, address

**Signing Identity**:
The ledger key that authorizes a transaction for a **Wallet**. Distinct from the **User** who requested it.
_Avoid_: wallet, user

**Instruction**:
One operation a **User** submits for its **Organization** that a second User must approve before the backend resolves its **Signing Identity**. Its maker and checker are always two different Users.
_Avoid_: request, payment instruction

**Issuer**:
The legal issuer of an asset: BI for **RD** and **SRBI**, the government for **SBN**. Recorded with the asset; it does not by itself grant the right to mint.
_Avoid_: minter, notary

**Issuer Representative**:
A simulated **Business Role**, held by a BI **User**, that gives issuer approvals on behalf of an **Issuer** that is not an **Organization**, such as the government for **SBN**. Separate from BI's operator, approver and notary functions.
_Avoid_: issuer (the Issuer stays the legal party)

**Treasury Wallet**:
BI's **Wallet** that receives and pays **RD** for BI's own business: **Primary Award** proceeds, **Coupon Payments** and **Redemption** payments. It never mints.
_Avoid_: BI wallet, reserve

**Custodian Wallet**:
BI's **Wallet** that holds the **DFABI** of a **Series** between its mint and its sale by **Primary Award**. What it holds is unsold inventory and earns no **Entitlement**.
_Avoid_: issuer wallet, treasury

**RD Settlement Wallet**:
A bank's **Wallet** for **RD**: it receives **RD Issuance**, pays and receives in **DvP**, receives **Coupon Payments** and **Redemption**, and is the source of **RD Redemption**.
_Avoid_: cash account

**DFABI Holding Wallet**:
A bank's **Wallet** that holds its **DFABI** of every **Series**.
_Avoid_: securities account, custody account

**Minting Wallet**:
The **Wallet** whose **Signing Identity** alone may mint an asset. Always a BI Wallet in this sandbox.
_Avoid_: issuer, issuer address

**Notary**:
The function that must approve every movement of one **Asset Instance** and enforces its policy. BI holds it for **RD** and every **Series**, under a dedicated **Signing Identity** per Asset Instance.
_Avoid_: issuer, custodian (distinct functions)

**Tokenization Operator**:
The role BI plays for a **Series** it did not legally issue: it creates and services the token on the issuer's behalf.
_Avoid_: issuer (for SBN)

## RD Conversion

**Giro Account**:
A bank's current account at BI, held in **Mock RTGS**.
_Avoid_: reserve account, RTGS balance

**RD Issuance**:
Conversion of a bank's **Giro Account** balance into **RD**, only after **Mock RTGS** confirms the funding.
_Avoid_: RD mint (mint is one step of it)

**RD Redemption**:
Conversion of a bank's **RD** back into **Giro Account** balance. Not atomic with the **Mock RTGS** credit.

**Conversion Reference**:
The unique reference that ties one **RD Issuance** or **RD Redemption** across **Mock RTGS** and the ledger.

## Lifecycle

**Auction**:
BI's sale of a **Series** to banks by bidding, run in **Mock D-ETP**. It fixes the **Settlement Date** of its **Awards**.

**Settlement Date**:
The date an **Auction**'s **Awards** settle on, from which price, yield and settlement amount are computed under the **Series**' calculation convention.
_Avoid_: auction date, value date

**Award**:
The result of an **Auction** for one winning bank: **Series**, **Nominal**, price, settlement amount and date. An Award is not settled until its **Primary Award** completes.
_Avoid_: allotment

**Primary Award**:
Settlement of an **Award**: the first sale of a **Series** from BI to a bank, by **DvP**.
_Avoid_: subscription

**Secondary Settlement**:
A transfer of **DFABI** between banks after the **Primary Award**, settled by **FoP** or **DvP**.

**Trade Proposal**:
A seller's signed offer of one **Secondary Settlement** to one buyer: **Series**, **Nominal**, price, settlement amount, **DvP** or **FoP**, and deadline. Each change is a new version.
_Avoid_: quote, order

**Trade Acceptance**:
The buyer's signed agreement to one exact version of a **Trade Proposal**.
_Avoid_: confirmation

**DvP (Delivery versus Payment)**:
Settlement where the **DFABI** leg and the **RD** leg both happen or neither happens.

**FoP (Free of Payment)**:
Settlement of a **DFABI** transfer with no **RD** leg.

**Coupon Payment**:
A periodic **RD** payment to holders of an **SBN** **Series**, per their **Entitlement**.

**Settlement Attempt**:
One try at settling a business obligation, such as an **Award**, a trade, an **Entitlement** or a conversion. An obligation may need several attempts but settles at most once.
_Avoid_: retry, transaction

**Recovery Engine**:
The part of each **Organization**'s application that brings every **Settlement Attempt** to a known end: settled, cancelled with assets returned, or escalated.

**Recovery Console**:
Where an **Organization**'s **Users** monitor **Settlement Attempts** and approve recovery actions within their own authority.

**Mirror correction**:
A **Recovery Console** action under maker-checker that brings an **Asset Instance**'s policy balances back to canonical ownership after a failed callback. It never changes ownership or supply. BI's recovery **Signing Identity** (`bi.recovery`) applies it, and only it.
_Avoid_: rebalance, mirror reset

**Secondary Market**:
Where banks trade **DFABI** with each other after the **Primary Award**: **Trade Proposals**, **Trade Acceptances** and their **Secondary Settlements**. A console section; in page text prefer the specific term.
_Avoid_: OTC desk, exchange

**Asset Servicing**:
BI's and each bank's handling of a **Series** after issuance: **Coupon Events**, **Redemption Events** and the **Treasury Wallet** payments behind them. A console section; in page text prefer the specific term.
_Avoid_: corporate actions

**Coupon Event**:
One scheduled **Coupon Payment** of a **Series**, from its **Record Date** snapshot until every **Entitlement** is paid or settled.
_Avoid_: coupon run, payout batch

**Record Date**:
The date on which holdings are fixed to compute **Entitlement**.

**Checkpoint**:
The single point in ledger history at which holdings are fixed, for a **Record Date** or for **Redemption**.
_Avoid_: snapshot time, cut-off

**Entitlement**:
The amount of a **Coupon Payment** or **Redemption** a holder is owed, from its holding on the **Record Date**. BI's internal payment authorization record: a bank receives its own calculation details and payment confirmation, and approves nothing.

**Payment Authorization**:
BI's approval of one specific **RD** payment from the **Treasury Wallet**: a **Coupon Payment**, a **Redemption** or the return of **Primary Award** proceeds to the **Issuer**. Usable once.
_Avoid_: payment instruction

**Proceeds Sweep**:
The return of a **Tranche**'s **Primary Award** proceeds from the **Treasury Wallet** to the **Issuer** once its distribution is over: the **RD** is burned under a **Payment Authorization**, then the Issuer's account is credited.
_Avoid_: proceeds transfer

**Maturity**:
The contractual date on which the principal of a **Series** becomes due and **Redemption** becomes eligible for execution. Trading terminates separately at the applicable Trading Cutoff.

**Trading Cutoff**:
The last moment a **Series** may be traded before **Maturity**. After it only **Redemption** remains.
_Avoid_: market close (a daily state)

**Redemption**:
Payment of face value in **RD** to a holder in exchange for its **DFABI** at **Maturity**.
_Avoid_: RD redemption (use **RD Redemption**)

**Redemption Event**:
The **Redemption** of one **Series** at **Maturity**, from its **Checkpoint** until every holder is paid.

**Retirement**:
The final removal of a **Series** from circulation once every unit is redeemed.

**Business Calendar**:
BI's versioned record of business days and holidays that every Organization uses to compute dates and accrued interest. BI is its only source; each version is distributed to every bank.
_Avoid_: holiday list, trading calendar

## External Systems

**Business Message**:
A signed off-ledger instruction sent from one **Organization** to another, such as an **Award** notification or a trade proposal. It never counts as settlement; only the ledger does.
_Avoid_: notification, event

**Mock RTGS**:
The simulated RTGS that holds every **Giro Account** and is the source of truth for conventional rupiah funding.

**Mock D-ETP**:
BI's simulated auction platform, shared by all banks, and the source of truth for **Auctions** and **Awards**.

## Decentralization

**Infrastructure Decentralization**:
Each **Organization** runs its own frontend, backend, application database, ledger node and private state.

**Operational Decentralization**:
Atomic settlements already fully prepared and delegated can still be executed by their settlement parties while BI's node is unavailable. Starting a new transaction still needs BI.
_Avoid_: full independence from BI
