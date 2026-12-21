# Architecture

How the parts of RD-v2 fit together and why. Read it whole before your first change; later, enter by the
[navigation index](#10-where-to-look).

This file explains structure and points to the source of truth for everything else:

| For | Go to |
|---|---|
| what the system must do | the [specification](docs/spec/sandbox-rd-dfabi-specification-v2.md), cited here as `§5.6` |
| why a decision was taken | the ADRs in [`docs/adr/`](docs/adr/), cited here as `ADR-0008` |
| what a term means | [`GLOSSARY.md`](GLOSSARY.md); bold terms below are defined there |
| ports, versions, digests, commands | [`README.md`](README.md), [`infra/devnet/README.md`](infra/devnet/README.md), [`infra/s4/README.md`](infra/s4/README.md) |
| what is proven and what is open | [`docs/validation/traceability.md`](docs/validation/traceability.md) |

The spec, ADRs and tickets say Bank A, B and C; the code and this file say Bank BRI, Bank Mandiri and Bank BCA.

## Contents

1. [Purpose and scope](#1-purpose-and-scope)
2. [Organizations and deployment](#2-organizations-and-deployment)
3. [Ledger layer](#3-ledger-layer) (with the [ledger integration map](#34-ledger-integration-map))
4. [Backend](#4-backend)
5. [Frontend](#5-frontend)
6. [Services and packages](#6-services-and-packages)
7. [Key flows](#7-key-flows)
8. [Controls and security](#8-controls-and-security)
9. [Testing seams](#9-testing-seams)
10. [Where to look](#10-where-to-look)
11. [Known limits and open items](#11-known-limits-and-open-items)

## 1. Purpose and scope

RD-v2 is a non-production sandbox with synthetic data. BI and three banks issue, settle and service two kinds of asset on
one shared Besu network, each **Organization** running its own stack (§1.1, §1.2):

- **RD**, the only **Settlement Asset**. BI mints it against confirmed Giro funding and burns it back (ADR-0007).
- **DFABI**, one **Series** of a bond **Product**: **SRBI** (discount, issued by BI) or **SBN** (fixed coupon, issued by the
  Government, with BI as **Tokenization Operator**).

Scope is the whole lifecycle: **RD Issuance**, transfer and **RD Redemption**; **Auction** and **Primary Award**;
**Secondary Settlement** by **FoP** and **DvP**; **Coupon Payment**; **Maturity**, **Redemption** and **Retirement**; plus
policy administration, recovery, reconciliation and supervision (§1.4).

Three ideas shape everything else:

1. **The ledger is the truth; the application orchestrates.** Noto is canonical for ownership, Pente holds private policy,
   Besu gives finality and atomicity (§2.4). A database row, a receipt or a **Business Message** never proves settlement.
2. **A Product is configuration, not code** (ADR-0001). New behaviour means a new **Contract Module** version, and it
   applies only to new Series.
3. **Each Organization is autonomous except for the Notary.** BI is **Notary** of every **Asset Instance**, so nothing new
   settles while BI's Paladin node is down. This is an accepted exemption: source requirement R2 is `NOT MET` (§1.3,
   ADR-0002, ADR-0017).

**Out of scope** (§14 is the full list): production readiness, high availability and hardening; a non-BI or failover
Notary; retail holders; real RTGS or D-ETP; forced transfer or burn; Noto upgrades and migration between Asset Instances;
partial fills and BI trade matching. There is no money-market lending (PUAB) and no liquidity-saving mechanism (LSM).
Reopening a Series with a second **Tranche** is **[Extended]** (§1.6): the backend and the Contract Module refuse it today.

## 2. Organizations and deployment

### 2.1 One stack per Organization

One backend image and one frontend image serve all four Organizations (§3.1, ADR-0005). What makes a stack BI's or a
bank's is its configuration file in [`infra/local/organizations/`](infra/local/organizations/): id, role (`bi` or `bank`)
and **Wallets** with their **Signing Identities**.

```mermaid
flowchart TB
  subgraph BI["BI: namespace rd-v2-bi"]
    biF[frontend] --> biB[backend] --> biDB[(app PostgreSQL)]
    biB --> rtgs[Mock RTGS] & detp[Mock D-ETP]
    biB --> biP["Paladin node<br/>notary of every Asset Instance"] --> biN[Besu node]
    biB -. read only .-> biN
    biB --> biI[IPFS node]
  end
  subgraph BANK["Each bank: rd-v2-bri, rd-v2-mandiri, rd-v2-bca"]
    bF[frontend] --> bB[backend] --> bDB[(app PostgreSQL)]
    bB --> bP[Paladin node] --> bN[Besu node]
    bB -. read only .-> bN
    bB --> bI[IPFS node]
  end
  biB <-->|"plane 1: signed Business Messages, mTLS"| bB
  biP <-->|"plane 2: Paladin transport"| bP
  biN <-->|"plane 3: QBFT, one shared chain"| bN
  biI <-->|private swarm| bI
```

Banks also message each other on plane 1 (secondary trades, §5.8) and peer with each other on planes 2 and 3 and in the
IPFS swarm. The three planes and their protection are in §3.2.

**Own nodes only.** A backend gets the URLs of its own Paladin, Besu and IPFS node and of no other Organization's:

| Organization's backend | Writes to the ledger through | Reads Besu directly through | Documents through |
|---|---|---|---|
| BI | `paladin-bi` | `besu-bi` | `ipfs-bi` |
| Bank BRI | `paladin-bri` | `besu-bri` | `ipfs-bri` |
| Bank Mandiri | `paladin-mandiri` | `besu-mandiri` | `ipfs-mandiri` |
| Bank BCA | `paladin-bca` | `besu-bca` | `ipfs-bca` |

Each Paladin node uses its own Organization's Besu node as its base ledger endpoint. The backend never sends a transaction
to Besu itself: [`besu.ts`](apps/backend/src/besu.ts) is read-only and every write, public ones included, goes through
Paladin.

**IPFS** is a private swarm with one kubo node per Organization. It carries only approved, non-confidential documents: the
BDT document and the **Terms Manifest** (§2.10). A CID read from `AssetRegistry` is fetched, verified against its bytes and
pinned on the reader's own node, so a bank can check Series terms without BI.

### 2.2 The three ways to run it

| Deployment | What it is | Use it for | Source of truth |
|---|---|---|---|
| **compose stack** | four stacks (frontend, backend, PostgreSQL) plus the two mocks in Docker Compose; no ledger node unless the devnet overlay is added | UI and workflow development | [`infra/local/compose.yaml`](infra/local/compose.yaml), [`README.md`](README.md) |
| **devnet** | the kind cluster `rd-v2-devnet`: a Besu, Paladin and IPFS node per Organization, each in its own namespace (ADR-0022) | S3 tests, contract and Paladin work | [`infra/devnet/README.md`](infra/devnet/README.md) |
| **S4 deployment** | the four stacks deployed beside those nodes in the same namespaces, with NetworkPolicy and the shared public contracts | S4 tests, the whole system end to end | [`infra/s4/README.md`](infra/s4/README.md) |

[`infra/devnet/compose.yaml`](infra/devnet/compose.yaml) is the overlay that points the compose backends at devnet nodes.
Once the S4 NetworkPolicies are applied, those compose backends are refused.

In the S4 deployment each node's RPC is open to its own Organization's backend, its namespace's Paladin operator and the
host only. The sandbox never touches the shared cluster; migration to it is deferred (ADR-0022).

## 3. Ledger layer

### 3.1 Two ledgers, three kinds of contract

Every on-chain effect ends on the one Besu chain. What differs is who can read it and what runs to allow it:

| Layer | What it is | Who reads it | Why it is there |
|---|---|---|---|
| **Besu public** | ordinary Solidity in [`contracts/src/`](contracts/src/) | everyone | facts all four Organizations must check without trusting BI: the registry, deadlines, the lease, atomic execution |
| **Paladin Pente** (private group) | Solidity run in a private EVM whose only member is BI's notary identity; Besu sees commitments | BI only | confidential policy: eligibility, limits, caps, payment authorizations |
| **Paladin Noto** (private token) | upstream token contract on Besu; balances are private states held by their owner and the **Notary** | owner, counterparty, BI | canonical ownership and supply |

Noto and Pente are used as released: official Paladin v1.0.1-rc.2, unmodified, never forked or patched (§3.6, ADR-0015).
Everything RD-v2 adds is its own Solidity.

```mermaid
flowchart TB
  subgraph PUB["Besu public: shared, one of each per chain"]
    REG[AssetRegistry]
    GUARD[SettlementDeadlineGuard]
    LEASE[LeaseGuard]
    MAND[MandateGuard]
    PAYM[AwardPayments]
    FACT[RestrictedAtomFactory] -->|creates one per settlement| ATOM[RestrictedAtom]
    ATOM -->|1: check| GUARD
    GUARD -->|status, dates| REG
  end
  subgraph RDG["Pente group of RD: BI only"]
    RDH["RdCoreHook<br/>uses TransferLocks"]
    RDH -->|"asks before every operation"| RDM["RdPolicy, RdObligation, RdServicing<br/>replaceable"]
  end
  subgraph SG["Pente group of one Series: BI only"]
    DH["DfabiCoreHook<br/>uses TransferLocks, SeriesLifecycle"]
    DH <-->|"asks, as RD does"| MOD["CashflowModule<br/>replaceable"]
  end
  RDN["Noto: RD"]
  DN["Noto: the Series"]
  RDH <-->|"hook calls, then the Noto call"| RDN
  DH <-->|"hook calls, then the Noto call"| DN
  RDH & DH -->|"PenteExternalCall: new operation"| LEASE
  RDH & DH -->|"PenteExternalCall: activate"| REG
  RDH -->|"PenteExternalCall: a debit by BI"| MAND
  RDH -->|"PenteExternalCall: an Award's payment"| PAYM
  DH -->|"PenteExternalCall: issue, FoP, redeem"| GUARD
  DH -->|"PenteExternalCall: is this atom paid?"| PAYM
  DH -->|"PenteExternalCall: redeem"| ATOM
  ATOM -->|2: DFABI spendLock, unless a redemption| DN
  ATOM -->|3: RD spendLock| RDN
```

One RD Asset Instance exists, and one Asset Instance per Series. All of them share the public contracts and nothing else.

### 3.2 The contracts

Contracts document their own rules in NatSpec; §4 is the specification and §4.7 the security standard for every hook.

**Besu public**

| Contract | Role | Deployed by | Called by |
|---|---|---|---|
| [`AssetRegistry`](contracts/src/AssetRegistry.sol) | directory of Asset Instances: addresses, Terms Manifest CID, cutoff, Maturity, freeze window, status and suspension (§4.4); the admitted settlement factories | `bi.asset.registrar` | `bi.asset.registrar` writes, and `bi.approver` confirms a factory; a hook activates and retires its own entry; every backend reads |
| [`RestrictedAtomFactory`](contracts/src/RestrictedAtomFactory.sol) and [`RestrictedAtom`](contracts/src/RestrictedAtom.sol) | one atom per settlement: the guard check, then one `spendLock` per leg, all or nothing (§4.5) | factory: `bi.deployment`; atoms: the factory | the creating party (BI, or the seller); executors and cancellers through per-atom identities; the group of the Series for a redemption |
| [`AwardPayments`](contracts/src/AwardPayments.sol) | which RD lock pays which Award, by fingerprint: the RD hook records it, a Series' hook asks before it hands its own lock over | not deployed yet | `RdCoreHook` records; `DfabiCoreHook` asks before it issues or burns (ADR-0026) |
| [`MandateGuard`](contracts/src/MandateGuard.sol) | Besu's part of a debit under a bank's permission: its period, and one use per identifier (ADR-0025); the time a replacement module or an expired Award waits for | not deployed yet | `RdCoreHook`, `DfabiCoreHook` |
| [`SettlementDeadlineGuard`](contracts/src/SettlementDeadlineGuard.sol) | Besu-time checks: deadline, trading cutoff, freeze window, Maturity, instance status (§4.6) | `bi.deployment` | every atom as operation 0; the DFABI hook as it issues, transfers FoP and redeems |
| [`LeaseGuard`](contracts/src/LeaseGuard.sol) | fail-closed lease and startup barrier around a BI outage (§9.6) | `bi.lease.keeper` | `bi.lease.keeper` renews; `AssetRegistry` names that key; every core hook checks it before a new operation |

`AssetRegistry` cannot be replaced, so its keys can ([`KeyRing`](contracts/src/KeyRing.sol)): two of the registrar, the
approver and the recovery key agree on a new key for any role, and the new key accepts the role itself. `RdCoreHook` uses
the same rule, led by `bi.policy.admin`, and so does `DfabiCoreHook`; modules read their keys from their hook.

In S4, [`apps/backend/s4/ledger-contracts.ts`](apps/backend/s4/ledger-contracts.ts) deploys these four from BI's node, once
per chain. S3 files deploy their own.

**Paladin Pente, private to BI**

| Contract | Role | Instances |
|---|---|---|
| [`RdCoreHook`](contracts/src/RdCoreHook.sol) | RD's only entry point: supply, mirror, locks, **Conversion References**, keys (§4.3). It asks its three modules before every operation (ADR-0025) | 1 |
| [`RdPolicy`](contracts/src/RdPolicy.sol) | RD's rules: limits for all and for one **Wallet**, eligibility, pauses, market, suspended and frozen **Wallets** | 1, replaceable; it takes every value over from the one before it |
| [`RdObligation`](contracts/src/RdObligation.sol) | who may debit a **Wallet** and for what; the entries a bank signed for BI to debit, in order | 1, replaceable |
| [`RdServicing`](contracts/src/RdServicing.sol) | RD set aside per **Coupon Event** or **Redemption Event**, and its **Payment Authorizations** | 1, replaceable |
| [`DfabiCoreHook`](contracts/src/DfabiCoreHook.sol) | a Series' only entry point: Awards, supply, where each unit is, locks, eligibility, **Denomination**, lifecycle status (§4.3). Units are issued and redeemed only against payment (ADR-0026) | 1 per Series |
| [`CashflowModule`](contracts/src/CashflowModule.sol) | the rules of every product: Tranche caps, what a lock may be for, suspended **Wallets**, cash-flow events and redemption lists, and the RD **Wallet** each holder is paid in | 1 per Series, replaceable |

BI's deployment saga ([`deployments.ts`](apps/backend/src/deployments.ts)) deploys these as `bi.deployment` (§5.1).

Shared code inside them, never deployed on its own:

- [`CoreHook`](contracts/src/CoreHook.sol): what both hooks share: keys, the binding to one Noto, the mirror and its
  correction, the lease check, the replacement of modules. [`HookModule`](contracts/src/HookModule.sol) is the base of every
  module: it answers only its hook.
- [`TransferLocks`](contracts/src/TransferLocks.sol): a hook's record of the locks on its Noto, and the check of each
  `handleDelegateUnlock` callback.
- [`SeriesLifecycle`](contracts/src/SeriesLifecycle.sol): the one rule for status changes, used by both `DfabiCoreHook` and
  `AssetRegistry` so the two cannot disagree.
- [`EntitlementBatch`](contracts/src/EntitlementBatch.sol): the commitment to an Entitlement list, recomputed in two groups
  ([3.5](#35-why-rd-and-dfabi-sit-in-separate-groups)).

**Paladin Noto.** Each Asset Instance has one Noto in hooks mode. Its notary authority on Besu is the hook group's address,
so a movement needs the hook's consent: the owner asks, BI's node runs the hook in the private group, and the hook emits the
Noto call as a `PenteExternalCall` in the same Besu transaction. If any part reverts, everything reverts (§4.2, §4.3).

**The mirror.** A hook cannot read Noto's private balances, so it keeps a *mirror* from its callbacks. The mirror is derived:
reconciliation checks it against Noto, and only **Mirror correction** repairs it (§9.5, §9.7).

**One exception to "the hook decides".** When an atom executes, its `spendLock` calls run no hook. Policy was checked when
each party locked; at execution only the public guard speaks. Besu settles first and the hook learns through the
`handleDelegateUnlock` callback. This is what lets a fully delegated atom settle while BI is offline (§1.3), and it is why
the lease guard and the mirror reconciliation exist.

Contract rule to keep when editing hooks: emit every event a backend consumes from the contract the transaction targets,
never from a module it calls (ADR-0020).

### 3.3 Signing Identities

A **Signing Identity** is a key name in an Organization's own Paladin key manager; the key never leaves the node and the
backend never sees it (§3.4). BI uses one identity per function, so no single identity can both authorize and execute
(§2.3 has the full table with constraints):

| Signing Identity | Does only |
|---|---|
| `<series>.<instance>.notary` | Notary of one Asset Instance |
| `bi.deployment` | deploys into hook groups, binds, activates |
| `bi.asset.registrar` | writes `AssetRegistry`; proposes a settlement factory and withdraws one |
| `bi.approver` | the second key: admits a settlement factory, confirms a replacement module, approves an **Award**, a write-down or an early redemption, declares `COMPROMISED` |
| `bi.key.recovery` | agrees on the replacement of a key, and nothing else; kept off the daily node |
| `bi.policy.admin` | policy parameters, Tranches, Series status; records **Awards**; proposes and installs a replacement module |
| `bi.rd.conversion.registrar` | registers and voids Conversion References; authorizes the **Proceeds Sweep** |
| `bi.rd.minter`, `bi.dfabi.minter` | mint RD; prepare the issuance of an approved **Award**, and cancel it after its deadline |
| `bi.rd.redemption` | the delegate that burns RD in an RD Redemption |
| `bi.dfabi.redemption` | burns a holding as its holder is redeemed |
| `bi.coupon.servicer` | Coupon Event registration, every **Payment Authorization** of a coupon or a Redemption, payment records |
| `bi.rd.operator` | relays what a bank signed for BI to debit, and starts those debits |
| `bi.recovery` | Mirror correction |
| `bi.lease.keeper` | renews the lease |
| `bi.rd.treasury` | the **Treasury Wallet** |
| `<bank>.rd.settlement`, `<bank>.dfabi.holding` | a bank's **RD Settlement Wallet** and **DFABI Holding Wallet** |
| `<org>.atom.<atomRef>` | one Organization's part in one atom |

The split between BI's identities is an application control: all of them live on BI's node, whose administrator is inside
BI's trust boundary (§2.3, §8.3).

**Per-atom identities** (§8.6). A Besu observer sees who creates, executes and cancels an atom. Each Organization therefore
acts in an atom through an identity made for that atom and never reused. The factory takes an atom only from one of its executors and refuses a creator a second one; it does not judge
the other identities, or anyone could use up a party's identity before the party does. This gives pseudonymity per
transaction, not anonymity. The mapping lives in [`atoms.ts`](apps/backend/src/atoms.ts), as does `verifyAtom`, the check
every party runs before it delegates a lock.

### 3.4 Ledger integration map

Which ledger each operation touches, and whose node it enters through. "Through" is the Paladin node of the Organization
whose backend makes the call. For a Pente or Noto operation BI's node, as Notary, then always coordinates: a bank's Noto
call starts on the bank's node and needs BI's node to finish. A Besu-public call needs no Notary.

**Writes**

| Operation | Ledger and contract | Through | Signing Identity | Backend module |
|---|---|---|---|---|
| create hook group | Pente, new group | BI | none named; the instance's notary becomes its only member | `deployments.ts` |
| deploy module and hook; bind; activate | Pente, hook group | BI | `bi.deployment` | `deployments.ts` |
| deploy the token | Noto, new instance | BI | `bi.deployment` | `deployments.ts` |
| register an instance, set its metadata | Besu, `AssetRegistry` | BI | `bi.asset.registrar` | `deployments.ts`, `coupon-events.ts` (freeze window) |
| mirror a status in the registry | Besu, `AssetRegistry` | BI | `bi.asset.registrar` | `maturity-redemptions.ts`, `integrity.ts`; the hook itself mirrors `RETIRED` |
| change RD policy or the conversion pause | Pente, `RdPolicy` | BI | `bi.policy.admin` | `rd-policy.ts` |
| replace an RD module: deploy it, propose, confirm, install | Pente, hook group, `RdCoreHook`; the time on Besu, `MandateGuard` | BI | `bi.deployment`, `bi.policy.admin`, `bi.approver`, `bi.policy.admin` | `rd-modules.ts` |
| change DFABI eligibility, market status, freeze, pause | Pente, `DfabiCoreHook` | BI | `bi.policy.admin` | `dfabi-policy.ts`, `primary-awards.ts`, `reconciliation.ts`, `integrity.ts` |
| suspend a bank's holding; register the RD **Wallet** it is paid in | Pente, `CashflowModule` | BI | `bi.policy.admin` | `dfabi-policy.ts`, `primary-awards.ts` |
| approve a Tranche | Pente, `DfabiCoreHook` → module | BI | `bi.policy.admin` | `tranches.ts` |
| record an Award, then approve it | Pente, `DfabiCoreHook` | BI | `bi.policy.admin`, then `bi.approver` | `primary-awards.ts` |
| move a Series' status | Pente, `DfabiCoreHook` | BI | `bi.policy.admin` | `maturity-redemptions.ts`, `retirements.ts` |
| register or void a Conversion Reference | Pente, `RdCoreHook` | BI | `bi.rd.conversion.registrar` | `conversions.ts`, `coupon-payments.ts`, `maturity-redemptions.ts` |
| mint RD | Noto RD + its hook | BI | `bi.rd.minter` | `conversions.ts`, `coupon-payments.ts`, `maturity-redemptions.ts` |
| transfer RD between banks | Noto RD + its hook | paying bank | `<bank>.rd.settlement` | `transfers.ts` |
| queue, move, cancel or reject a waiting transfer; withdraw an acceptance | Pente, `RdObligation`, with the bank's signature | BI | `bi.rd.operator`; signed by `<bank>.rd.settlement` | `rd-debits.ts` |
| pay a waiting transfer (`transferFrom`) | Noto RD + its hook | BI | `bi.rd.operator` | `rd-debits.ts` |
| burn-lock RD and delegate it | Noto RD + its hook | redeeming bank | `<bank>.rd.settlement` | `redemptions.ts` |
| spend that burn-lock | Besu, Noto RD `spendLock` | BI | `bi.rd.redemption` | `redemptions.ts` |
| prepare the issuance of an Award (mint-lock) | Noto Series + its hook | BI | `bi.dfabi.minter` | `primary-awards.ts` |
| redeem a holding: burn it and execute its atom | Noto Series + its hook → `RestrictedAtom` | BI | `bi.dfabi.redemption` | `maturity-redemptions.ts` |
| transfer DFABI FoP | Noto Series + its hook (+ guard) | seller | `<bank>.dfabi.holding` | `secondary-trades.ts` |
| lock, prepare and delegate a DvP leg | Noto of the leg + its hook | the leg's owner | the owner's Wallet | `primary-awards.ts`, `secondary-trades.ts`, `maturity-redemptions.ts`; `recovery.ts` to take a lock back |
| create an atom | Besu, `RestrictedAtomFactory` | BI (Primary Award, Redemption) or seller (secondary DvP) | `<org>.atom.<atomRef>` | same three |
| execute an atom | Besu, `RestrictedAtom` → guard, the Notos of its legs | BI, or the seller for a secondary DvP | `<org>.atom.<atomRef>`; for a Redemption only the Series' hook group | same three |
| cancel an atom, retry a release | Besu, `RestrictedAtom` | a canceller | `<org>.atom.<atomRef>` | `recovery.ts` |
| cancel a lock delegated to its owner | Besu, Noto `cancelLock` | the lock's delegate | the owner's Wallet, or `bi.rd.redemption` | `recovery.ts` |
| register a Coupon Event, record a payment | Pente, `CashflowModule` | BI | `bi.coupon.servicer` | `coupon-events.ts`, `coupon-payments.ts` |
| authorize coupon payments | Pente, `RdServicing` | BI | `bi.coupon.servicer` | `coupon-payments.ts` |
| pay a coupon | Noto RD + its hook | BI | `bi.rd.treasury` | `coupon-payments.ts` |
| register a Redemption list, authorize its payments | Pente, `CashflowModule`; `RdServicing` | BI | `bi.coupon.servicer` | `maturity-redemptions.ts` |
| authorize a Proceeds Sweep, then burn | Pente, `RdCoreHook`; then Noto RD + its hook | BI | `bi.rd.conversion.registrar`; `bi.rd.treasury` | `proceeds-sweeps.ts` |
| correct a mirror | Pente, the instance's core hook | BI | `bi.recovery` | `mirror-corrections.ts` |
| renew the lease | Besu, `LeaseGuard` | BI | `bi.lease.keeper` | `startup-barrier.ts` |

**Reads**

| Read | Ledger | Through | Backend module |
|---|---|---|---|
| discover Asset Instances and their status | Besu, `AssetRegistry` events and state, from Paladin's block index | every Organization's own Paladin node | `registry.ts` |
| implementation slot and bytecode of each Noto proxy; chain id; block times | Besu JSON-RPC | every Organization's own **Besu** node | `integrity.ts`, `besu.ts`, `atoms.ts` |
| verify an atom before delegating | Besu, `RestrictedAtom`, factory and guard | each party's own nodes | `atoms.ts` |
| a Noto's events, locks and states | Noto, as far as this node holds the private states | own Paladin node | `ledger-events.ts` and the flow modules |
| supply and every owner's balance | Noto, as Notary | BI | `reconciliation.ts`, `supervision.ts` |
| hook mirror, authorizations, references | Pente | BI only; no bank holds that state | `reconciliation.ts`, `startup-barrier.ts` |

**Off the ledger entirely:** Auctions and bids (Mock D-ETP), Giro movements (Mock RTGS), **Trade Proposals** and **Trade
Acceptances** (Business Messages), terms documents (IPFS), the **Business Calendar**.

### 3.5 Why RD and DFABI sit in separate groups

Each Asset Instance has its own Pente group (ADR-0006). A shared group would put every asset behind one sequencer and let any
contract in it move another instance's token. Groups hold BI alone because every member must endorse every transaction: a
bank in the group would see all flows and could stall them (ADR-0002).

The cost is that **two groups cannot read each other**, while a coupon is a DFABI obligation paid in RD. Two bridges join them:

- **On Besu, for a DvP:** the `RestrictedAtom` spends one lock from each Noto in one transaction. No trust in BI is needed
  for atomicity.
- **In BI's backend, for servicing:** the backend carries facts from one group to the other. For a coupon it gives both hooks
  the same Entitlement list, and `EntitlementBatch` is recomputed in each. Nothing on the ledger proves the two lists are
  equal; that rests on BI's orchestration and reconciliation, an accepted trust limit (§5.9, ADR-0010).

## 4. Backend

[`apps/backend`](apps/backend/) is Fastify on PostgreSQL, one process and one database per Organization. Read
[`src/app.ts`](apps/backend/src/app.ts) first: it wires every module, and nothing is wired anywhere else.

### 4.1 Shape

```mermaid
flowchart LR
  ui[frontend] -->|"/v1, session + CSRF"| routes["route modules<br/>auth.ts declares access"]
  peers[other backends] -->|"mTLS listener"| msg["messaging.ts<br/>inbox and outbox"]
  routes -->|Instruction or record| db[(PostgreSQL)]
  msg --> db
  db --> engine["recovery.ts<br/>Recovery Engine poll"]
  engine -->|"one handler per flow"| flows[flow modules]
  flows --> P["PaladinAdapter<br/>paladin.ts"]
  flows --> R["MockRtgsAdapter, MockDetpAdapter<br/>BI only"]
  flows -->|outbox row| db
  flows --> B["BesuAdapter, read only"]
  flows --> I[IpfsAdapter]
```

A request does not carry a flow. It checks, records and returns; the next poll does the work. So every flow survives a
restart: its state is a row, and its next step is decided from that row and canonical ledger state. The exception is a
Tranche or mint-authorization approval, whose single hook call runs inside the request (`tranches.ts`).

**Seams.** Each adapter is the only code that speaks to its system, and S1 replaces it with a stand-in:

| Seam (interface) | Production adapter | Second adapter |
|---|---|---|
| `PaladinAdapter`: all ledger writes and most reads | [`src/paladin.ts`](apps/backend/src/paladin.ts) | [`test/scripted-paladin.ts`](apps/backend/test/scripted-paladin.ts) |
| `BesuAdapter`: own Besu node, read only | [`src/besu.ts`](apps/backend/src/besu.ts) | [`test/scripted-besu.ts`](apps/backend/test/scripted-besu.ts) |
| `IpfsAdapter`: pin and fetch, CID verified | [`src/ipfs.ts`](apps/backend/src/ipfs.ts) | [`test/scripted-ipfs.ts`](apps/backend/test/scripted-ipfs.ts) |
| `MockRtgsAdapter`, `MockDetpAdapter`: BI only, so that real systems can replace the mocks (§3.5) | [`src/mock-rtgs.ts`](apps/backend/src/mock-rtgs.ts), [`src/mock-detp.ts`](apps/backend/src/mock-detp.ts) | none needed: tests run the mock services themselves |

**The Paladin adapter is the key seam.** It is deep: callers speak in hook groups, locks, atoms and supplies, and never see
an SDK shape. `pnpm lint` refuses the Paladin SDK anywhere else in application code. Three facts belong to its interface:

- **Every write takes an idempotency key**, and a key the node already holds is the same transaction. A key therefore comes
  from an id unique across every deployment, never from a business reference alone ([`CODING_STANDARDS.md`](CODING_STANDARDS.md)).
- **A timeout means unknown, not failed.** Ask `transaction(key)` before sending again.
- **A receipt is progress, not finality.** Finality comes from a Noto event in a confirmed block, or the atom's own status.

`scripted-paladin.ts` is a working model of the ledger (hooks, Noto, atoms, lost replies, a node that is down), so S1 tests
whole flows without Paladin. A new adapter method needs both adapters.

### 4.2 BI and bank roles

`config.organization.role` decides what `app.ts` builds. BI alone gets the deployment saga, policy, Tranches, Coupon Event
scheduler, reconciliation of supply, the lease and the mock adapters; a bank alone gets `transfers` and `secondaryTrades`
settlement. Flows with two sides (RD Redemption, Primary Award, Redemption) are one module that plays BI's or the bank's
part. A route of a BI-only module answers a bank with `403`: hiding a menu is never the control (§3.1).

### 4.3 Modules by responsibility

Paths are under `apps/backend/src/`. Most flow modules export a *handler* or runner, registered on the Recovery Engine, and
a `…Routes` function. The header comment of each file is its detailed description and state machine.

**Settlement engine**

| Module | Interface | Notes |
|---|---|---|
| `recovery.ts` | `recoveryEngine`: `open`, `next`, `submit`, `register`, `recoverNow`; `decide` | the deepest module: attempts, fixed keys, escalation and recovery for every flow. `decide` is the §9.3 table as a pure function |
| `ledger-writes.ts` | `ledgerWrite`: a write outside a Settlement Attempt, sent again under a new key after a refusal; the fifth refusal raises an incident, and resolving it starts the write again |
| `series-policy.ts` | `seriesPolicyChange`: every policy change on a Series' DFABI hook, one at a time under a database lock, since the hook takes only the next version |
| `giro.ts` | `book`: every Mock RTGS movement, once per reference. It answers a confirmation, throws `MockRtgsRefusal` when nothing was booked for certain, and any other error means the outcome is unknown |
| `mint-room.ts` | `reserveMint`: whether the RD hook would take a mint, asked under one database lock before the debit that funds it; debits whose mint has not landed count |
| `atoms.ts` | `atomSigningIdentity`, `verifyAtom`, `atomCommitment` | per-atom identities and the check before delegation |
| `commitments.ts` | EIP-712 hash functions (§2.8) | a commitment binds data and grants no authority |
| `ledger-events.ts` | event intake with a saved checkpoint (§7.4) | gives confirmed blocks to the flows |
| `poll.ts` | `pollLoop` | never two runs at once; the only timer loop |

**RD flows**

| Module | Owns | Runs on |
|---|---|---|
| `conversion-record.ts` | the record of one conversion, its moves and its lock, shared by the two flows below | both |
| `conversions.ts` | RD Issuance, and void-before-compensate (§5.2) | both |
| `transfers.ts` | RD transfer, a bank's own limits (§5.3), and a transfer handed to the payment queue | bank |
| `rd-debits.ts` | the payment queue: what each bank signed and cannot pay yet, debited when its turn comes; acceptances a payee withdraws (ADR-0025) | BI |
| `rd-terms.ts` | what a bank signs for `RdObligation`, and the place of a transfer; imports no flow | both |
| `redemptions.ts` | RD Redemption (§5.4) | both |
| `rd-policy.ts` | the six RD limits, pause, market status, suspension, freeze, eligibility (§6.2, §6.3) | BI |
| `rd-modules.ts` | replacing a module of the RD hook while RD circulates: comparison with the ledger, two persons, notice to every bank, the check afterwards (ADR-0025) | BI; a bank stores the notice |

**DFABI issuance and trading**

| Module | Owns | Runs on |
|---|---|---|
| `products.ts`, `series.ts`, `bdt.ts` | Products, Series terms with approval, the BDT document (§2.5) | BI |
| `asset-instances.ts`, `deployments.ts` | the request and the resumable deployment saga, for RD and every Series (§5.1) | BI |
| `instances.ts` | BI's Asset Instances as deployed, and the Signing Identities that act on them; imports no flow | BI |
| `registry.ts` | discovery of Asset Instances, pinning of their documents (§4.4) | both |
| `tranches.ts` | Tranche cap and the single mint authorization | BI |
| `auctions.ts` | Auctions, bids, Awards through Mock D-ETP (§5.5) | both |
| `primary-awards.ts` | the Primary Award: issuance against payment in one atom (§5.6, ADR-0026) | both |
| `tranche-distribution.ts` | what became of a Tranche's Awards, asked by the sweep and Retirement | BI |
| `proceeds-sweeps.ts` | Proceeds Sweep (§5.11) | BI |
| `secondary-trades.ts`, `trade-pricing.ts` | Trade Proposals, FoP and DvP, exact pricing (§5.7, §5.8) | bank |
| `dfabi-policy.ts` | market status, eligibility, suspensions, freezes and requested pauses of a Series | BI |

**Servicing**

| Module | Owns | Runs on |
|---|---|---|
| `record-snapshot.ts` | holdings at a **Checkpoint**, by replay of Noto history (§5.9) | BI |
| `entitlements.ts` | the Entitlement calculation, a pure function | BI |
| `coupon-events.ts` | `couponEventScheduler`: snapshot, calculation, registration | BI; a bank stores its own notice |
| `coupon-payments.ts` | funding, authorization and payment of a Coupon Event | BI; a bank stores its own confirmation |
| `maturity-redemptions.ts` | Redemption Event and the Redemption atoms (§5.10) | both |
| `retirements.ts` | the Retirement conditions and status change (§5.11) | BI |

**Controls** ([section 8](#8-controls-and-security) explains how they act together)

| Module | Owns | Runs on |
|---|---|---|
| `reconciliation.ts` | supply invariant, mirrors, trades, attempts; findings, incidents and pauses (§9.5) | BI in full; a bank for its own trades and attempts |
| `pauses.ts` | which pauses are in force on RD conversions and each Series, and their lifts | BI |
| `mirror-corrections.ts` | Mirror correction (§9.7) | BI |
| `integrity.ts` | Noto implementation monitoring and **Compromised** (§8.7) | both |
| `startup-barrier.ts` | lease renewal and the barrier after a BI outage (§9.6) | BI |
| `recovery-console.ts` | manual recovery and incidents (§9.8) | both |
| `supervision.ts` | the BI Supervisor's ledger view (§8.4) | BI |

**People and approvals**

| Module | Owns |
|---|---|
| `users.ts`, `roles.ts`, `auth.ts` | Users, **Business Roles** and their segregation of duties, sessions. Every route declares `access`; `auth.ts` enforces it |
| `operations.ts` | the operation allowlist: who makes, who checks, which Signing Identity signs, which ledger method |
| `instructions.ts` | generic maker-checker over that allowlist (§6.5) |
| `decisions.ts` | the maker-checker rule every decision keeps, whatever its record: not by its maker, and no approval of what a revoked User submitted |
| `audit.ts` | the audit log: who, what, outcome; never amounts |

Maker-checker has two forms. A new one-shot operation is an entry in `operations.ts` and becomes an **Instruction**. A record
with its own lifecycle (Series terms, Asset Instance, Tranche, mint authorization, Awards, Proceeds Sweep,
Redemption Event, Retirement, calendar change) keeps maker and checker on its own routes. Both ask `decisions.ts`.

**Between Organizations**

| Module | Owns |
|---|---|
| `business-message.ts` | envelope signing and verification (§7.2, ADR-0019) |
| `messaging.ts` | the mTLS listener, inbox, outbox, resend; it never imports a flow |
| `message-flows.ts` | `messageHandlers` maps each message type to its flow module; `peerRoutes` adds what a flow serves to peers |
| `peers.ts` | the peer directory: pinned certificates and signing keys, no shared CA (§8.8) |
| `business-calendar.ts`, `calendar.ts` | business-day arithmetic; BI's versions and their distribution (§7.9) |

A flow sends a message with `enqueueMessage`, in the same database transaction as its state change. An accepted message waits
in the inbox; its handler's effect and its processed mark then commit together, so a repeated message has no second effect.

**Platform:** `config.ts` (all configuration and its checks), `db.ts` (migrations), `server.ts` (process start and stop),
`problem.ts` (RFC 9457 errors), `pagination.ts` (§7.8).

### 4.4 Background work

Everything asynchronous is a `pollLoop` started by `app.ts` or `server.ts`:

| Loop | Runs | On |
|---|---|---|
| Recovery Engine | every registered handler, then recovery of attempts past their deadline; includes the Coupon Event scheduler | both |
| ledger events | Noto events the flows wait on | both |
| registry listener, integrity monitor | discovery; implementation checks | both |
| reconciliation | on start, at its interval, and on demand before a Checkpoint, after a correction and for a Retirement | both |
| startup barrier | the barrier walk and lease renewal | BI |
| RD policy | approved changes not yet in the hook | BI |
| messaging | inbox, then outbox | both |

Intervals and deadlines are configuration; §6.2 gives the defaults. Multi-replica safety rests on PostgreSQL advisory locks
(`tryLocked` in `db.ts`).

### 4.5 Database

[`apps/backend/migrations/`](apps/backend/migrations/) holds numbered SQL files. Each backend applies the missing ones on
start, in order. The same schema serves BI and banks; a bank leaves BI's tables empty. Add a new file for a change; never
edit an applied one. The database holds workflow, read models, commitment preimages and salts. It is never the source of a
balance, and is never edited by hand to fix one (§2.4, §9.1).

Amounts are raw ledger units at scale 4, carried as decimal strings and `bigint` (ADR-0003). **Nominal** is in rupiah.

## 5. Frontend

[`apps/frontend`](apps/frontend/) is one React and Vite console for every Organization. It calls only its own backend, at
relative `/v1` URLs; the nginx proxy and its Content-Security-Policy hold it to that
([`nginx.conf.template`](apps/frontend/nginx.conf.template)).

| Concern | Where |
|---|---|
| shell, sign-in, page switch; RD, reconciliation and policy pages | [`src/App.tsx`](apps/frontend/src/App.tsx) |
| backend types, `usePoll`, `send` with the CSRF token | [`src/api.ts`](apps/frontend/src/api.ts) |
| sidebar by Organization role, enabled module and Business Role | [`src/navigation.ts`](apps/frontend/src/navigation.ts) |
| the Approvals queue: every decision the signed-in User may take, gathered from each module's list | [`src/approvals.ts`](apps/frontend/src/approvals.ts), [`src/approvals-page.tsx`](apps/frontend/src/approvals-page.tsx) |
| which button a User sees on a record | [`src/dfabi-actions.ts`](apps/frontend/src/dfabi-actions.ts), [`src/asset-instance-actions.ts`](apps/frontend/src/asset-instance-actions.ts), [`src/recovery-console.ts`](apps/frontend/src/recovery-console.ts) |
| one page per area | `src/*-page.tsx` |
| shared components, tokens | [`src/ui.tsx`](apps/frontend/src/ui.tsx), [`src/styles.css`](apps/frontend/src/styles.css) |

There is no router and no state library: the current page is React state, and data is polled. Logic that decides something
(navigation, actions, formatting) sits in `.ts` files with unit tests beside them; `.tsx` files render.

**Roles shape screens, the backend decides.** The sidebar hides a page a role cannot read and a page hides an action a role
cannot take, for clarity only. The same rule exists in the backend's `access` and maker-checker checks. Change both together.

[`DESIGN.md`](DESIGN.md) is the standard for every screen. A colour outside its token block fails `pnpm lint`.

## 6. Services and packages

| Part | What it is |
|---|---|
| [`services/mock-rtgs`](services/mock-rtgs/) | **Mock RTGS**: Giro Accounts, BI's RD technical account, the simulated Government and BI Monetary Operations accounts. Movements are keyed by Conversion Reference, so a repeat has no second effect |
| [`services/mock-detp`](services/mock-detp/) | **Mock D-ETP**: Auctions, bids, Awards and their rules, ranking included (ADR-0023). It also enforces maker-checker on Awards |
| [`packages/business-messages`](packages/business-messages/) | the contract between backends: envelope schema, one versioned JSON Schema per message type, test vectors. Data only |
| [`packages/convention`](packages/convention/) | price from yield and the settlement amount, in exact arithmetic. Shared by Mock D-ETP and the backends, so both sides compute the same number |
| [`apps/backend/bdt`](apps/backend/bdt/) | the official ICMA Bond Data Taxonomy v2.1 XSDs that Series documents are validated against. They sit beside the generator (`src/bdt.ts`), not in `packages/` |
| [`apps/backend/contracts`](apps/backend/contracts/) | compiled artifacts the backend deploys and calls, exported by [`contracts/export-artifacts.sh`](contracts/export-artifacts.sh); CI fails when they are stale |

Both mocks run in BI's environment with their own database and API. Banks reach them only through BI's backend.

## 7. Key flows

Common to every flow, and left out of the diagrams (§5.0, §9.1):

- A flow starts after maker-checker and runs as a **Settlement Attempt** on each Organization that acts in it.
- Organizations talk by signed Business Message (dashed arrows). The receiver verifies the claim on its own nodes; a message
  is never proof.
- `LEDGER_SETTLED` means final on Besu; `SETTLED` means every leg's canonical state is also reconciled.
- Where a Noto call is drawn to a token, BI's node runs the hook first ([3.2](#32-the-contracts)).

### 7.1 RD Issuance (§5.2, ADR-0007)

Funding first, mint second. Module: [`conversions.ts`](apps/backend/src/conversions.ts).

```mermaid
sequenceDiagram
  participant Bank as Bank backend
  participant BI as BI backend
  participant RTGS as Mock RTGS
  participant Hook as RdCoreHook (Pente)
  participant Noto as Noto RD
  Bank-->>BI: conversion.request
  BI->>BI: create Conversion Reference
  BI->>RTGS: debit Giro Account, credit RD technical account
  RTGS-->>BI: confirmed
  BI->>Hook: registerConversionReference (bi.rd.conversion.registrar)
  BI->>Noto: mint to bank.rd.settlement (bi.rd.minter)
  Note over Hook,Noto: the hook consumes the reference in the same transaction
  Noto-->>BI: Transfer event in a confirmed block
  BI-->>Bank: conversion.result ISSUED
```

A mint that cannot land is undone by **void-before-compensate**: void the reference in the hook, confirm the void, then
reverse in Mock RTGS, each step with its own approval. RD Redemption (§5.4, [`redemptions.ts`](apps/backend/src/redemptions.ts))
is the mirror image: the bank burn-locks and delegates to `bi.rd.redemption`, BI burns, and only a final burn is credited.

### 7.2 RD transfer between banks (§5.3)

One Noto transfer, no atom; BI's backend takes part only when the transfer has to wait. Module: [`transfers.ts`](apps/backend/src/transfers.ts).

```mermaid
sequenceDiagram
  participant A as Bank BRI backend
  participant PA as Bank BRI Paladin
  participant PB as BI Paladin (Notary)
  participant Besu
  participant M as Bank Mandiri backend
  A->>A: own daily and counterparty limits
  A->>PA: transfer (bri.rd.settlement)
  PA->>PB: request notarization
  PB->>PB: RdCoreHook: eligibility, freeze, pause, limits
  PB->>Besu: lease check, then Noto transfer, one transaction
  Besu-->>A: Transfer event in a confirmed block: SETTLED
  Besu-->>M: own node holds the new state: receipt recorded
```

A transfer the bank is short of RD for, or that stands behind another it has waiting, goes to the payment queue (ADR-0025,
[`rd-debits.ts`](apps/backend/src/rd-debits.ts)); one to "settle or reject" never does. The hook refuses a direct transfer that
would pass a waiting one, also from the bank's own node.

```mermaid
sequenceDiagram
  participant A as Bank BRI backend
  participant BI as BI backend
  participant O as RdObligation
  participant R as Noto RD
  A->>A: sign the transfer (bri.rd.settlement)
  A-->>BI: rd.debit.submitted
  BI->>O: submit, with the signature (bi.rd.operator)
  loop every poll
    BI->>O: whose turn is it?
    BI-->>A: rd.debit.status: why it waits
  end
  BI->>R: transferFrom, naming the entry
  R->>O: the hook asks: its turn, exactly as signed?
  BI-->>A: rd.debit.status: SETTLED, confirmed on the bank's own node
```

Two persons at the bank move a waiting transfer (`rd.debit.reordered`) or cancel it (`rd.debit.cancelled`), each with a new
signature. At the end of the RD service hours BI rejects what still waits, and Besu proves that the time has come.

### 7.3 Primary Award DvP (§5.6, ADR-0008, ADR-0026)

One `RestrictedAtom` per **Award**. Module: [`primary-awards.ts`](apps/backend/src/primary-awards.ts), which plays both sides.
No unit of a Series exists before it is paid for: the Nominal is created in the winning bank's Wallet by the same Besu
transaction that moves its RD.

```mermaid
sequenceDiagram
  participant BI as BI backend
  participant H as DfabiCoreHook
  participant D as Noto Series
  participant R as Noto RD
  participant F as RestrictedAtom
  participant Bank as Bank backend
  BI->>H: record the Award (bi.policy.admin), approve it (bi.approver)
  BI->>D: mint-lock the Nominal to the bank (bi.dfabi.minter)
  Note over H,D: the hook admits only an approved Award, exactly as approved
  BI-->>Bank: award.notification
  Bank->>Bank: check Award against own bid, check prepared outputs on own node
  Bank->>R: lock RD to bi.rd.treasury, naming the Award
  Bank-->>BI: award.prepared
  BI->>F: create through the factory (bi.atom.*)
  BI->>BI: verifyAtom
  BI-->>Bank: award.atom
  Bank->>Bank: verifyAtom on own nodes
  Bank->>R: delegateLock to the atom
  BI->>D: delegateLock to the atom
  Note over H,D: the hook refuses an atom that does not hold this Award's payment
  BI->>F: execute
  F->>F: SettlementDeadlineGuard check
  F->>D: spendLock: the units come into being
  F->>R: spendLock: the RD is paid
  Note over D,R: both legs or neither, the hooks then learn by callback
```

Both parties may execute and cancel. The Award, its mint-lock and its atom share one deadline, the start of the settlement
date's cut-off warning in the Business Calendar; until then BI cannot take the mint-lock back, and Besu checks the time.
No User cancels an Award: one that nobody pays ends after that deadline.
After every Award of the Tranche ends, BI returns the proceeds to the **Issuer** by Proceeds Sweep (§5.11).

### 7.4 Secondary DvP (§5.8, ADR-0009)

Agreed and settled bank to bank; BI's backend takes no part, though BI's node still notarizes each lock. Module:
[`secondary-trades.ts`](apps/backend/src/secondary-trades.ts).

```mermaid
sequenceDiagram
  participant S as Seller backend
  participant D as Noto Series
  participant F as RestrictedAtom
  participant R as Noto RD
  participant B as Buyer backend
  S-->>B: trade.proposal (one version, with its commitment)
  B->>B: recompute amounts from the terms on own IPFS node
  B-->>S: trade.acceptance (that version)
  S->>D: lock and prepare Nominal to the buyer
  S-->>B: trade.prepared, with the signed acceptance of the RD until D_trade
  B->>R: lock and prepare RD to the seller, with that acceptance
  B-->>S: trade.prepared
  S->>F: create through the factory (seller.atom.*)
  S-->>B: trade.atom
  S->>D: verifyAtom, then delegateLock
  B->>R: verifyAtom, then delegateLock
  S->>F: execute
  F->>D: guard check, then spendLock
  F->>R: spendLock
```

Executors are seller, buyer and BI; cancellers are seller and buyer only. Execution must come before
`min(D_trade, trading cutoff, next freeze window)` (§4.6). FoP (§5.7) replaces everything after the acceptance with one Noto
transfer by the seller, in which the DFABI hook calls the public guard.

### 7.5 Coupon Event (§5.9, ADR-0010)

The approved baseline is **approve once, execute automatically, control by exception**. The coupon terms are approved with
the Series. After that BI's scheduler runs every Coupon Event without a human step, records each step in the audit log, and
a person acts only on an exception. Modules: [`coupon-events.ts`](apps/backend/src/coupon-events.ts),
[`coupon-payments.ts`](apps/backend/src/coupon-payments.ts).

```mermaid
sequenceDiagram
  participant S as BI scheduler
  participant D as DfabiCoreHook + CashflowModule
  participant RTGS as Mock RTGS
  participant H as RdCoreHook
  participant N as Noto RD
  participant Bank as Bank backend
  Note over S: the Record Date Checkpoint is final
  S->>S: reconcile, then replay Noto history to the Checkpoint
  S->>S: calculate Entitlements from approved terms
  S->>D: registerCouponEvent with EntitlementBatch (bi.coupon.servicer)
  S-->>Bank: entitlement.notification (its own only)
  S->>RTGS: debit Government account, credit RD technical account
  S->>H: register the funding reference (bi.rd.conversion.registrar)
  S->>N: mint exactly the total to bi.rd.treasury (bi.rd.minter)
  S->>H: authorizeCouponPayments, single use (bi.coupon.servicer)
  Note over H: refuses a list that does not give the same commitment or sum to the funding
  Note over S: payment date, WIB
  loop each Entitlement
    S->>N: COUPON transfer to the bank (bi.rd.treasury)
    Note over H,N: the authorization is consumed in the same transaction
    S->>D: recordEntitlementPayment (bi.coupon.servicer)
    S-->>Bank: entitlement.payment
  end
```

- **Split authority.** `bi.coupon.servicer` authorizes and records but holds no RD; `bi.rd.treasury` pays but authorizes
  nothing.
- **An anomaly holds and never pays.** A failed snapshot, funding or payment waits for a `coupon-event.retry` Instruction
  made by a BI Operator and approved by a BI Approver. It resumes under the same funding and authorizations.
- **A blocked beneficiary holds only its own payment.** Banks approve nothing.

### 7.6 Maturity: Redemption and Retirement (§5.10, §5.11, ADR-0011, ADR-0026)

One **Redemption Event** per Series, one atom per holder. Modules:
[`maturity-redemptions.ts`](apps/backend/src/maturity-redemptions.ts), [`retirements.ts`](apps/backend/src/retirements.ts).
Unlike a coupon, this flow needs approvals: BI's maker and checker, and the **Issuer Representative** for SBN.

```mermaid
sequenceDiagram
  participant BI as BI backend
  participant H as Hooks (Pente)
  participant R as Noto RD
  participant F as RestrictedAtom
  participant D as Noto Series
  participant Bank as Bank backend
  Note over BI: trading cutoff: the Redemption Checkpoint
  BI->>BI: snapshot, Entitlements, approvals
  BI->>H: Series to TRADING_CLOSED, registry mirrors it
  BI->>H: register the list once no unit is locked (bi.coupon.servicer)
  BI->>R: fund once through Mock RTGS, mint the total to bi.rd.treasury
  BI->>H: one Payment Authorization per holder (bi.coupon.servicer)
  BI-->>Bank: redemption.notification
  Note over BI,H: at Maturity the Series moves to MATURED
  loop each holder
    BI->>R: lock principal in bi.rd.treasury, authorization RESERVED
    BI->>F: create the Redemption atom: the RD leg only, executed only by the Series' hook group
    BI->>R: verifyAtom, then delegateLock
    BI->>D: burn the holding (bi.dfabi.redemption)
    D->>F: the burn executes the atom in the same transaction
    F->>R: guard check, then principal to the bank
    Note over H: callback: authorization CONSUMED
    BI-->>Bank: redemption.paid, which the bank checks on its own node
  end
  Note over BI: later, every condition of Retirement holds
  BI->>H: Series to RETIRED after approval, and in the registry in the same transaction
```

A holding burns only in the transaction that pays its holder, so the bank has nothing to do and nothing to lose by not acting.
A missed deadline ends one attempt, never the obligation: the principal returns to `bi.rd.treasury` and BI tries again.

Retirement changes a status and deletes nothing. Its conditions, zero supply being only one, are in §5.11 and are rechecked
after approval.

## 8. Controls and security

### 8.1 Who is trusted

Banks distrust each other; BI is trusted and its node administrator is the trust limit (§8.3, ADR-0014). Ledger rules
protect one bank from another. Against BI itself there is detection (reconciliation, audit), not prevention. The threat
actors are in §8.5 and the accepted risks in §8.11. All of this assumes synthetic data.

| Control | Protects against | Enforced in |
|---|---|---|
| hook policy, single-use references and authorizations | an unfunded mint, double payment, a breach of limits | Pente hooks |
| atom, guard, verify-before-delegate | one leg settling alone, late settlement, a wrong atom | Besu contracts, `atoms.ts` |
| maker-checker, roles, operation allowlist | one person acting alone | `operations.ts`, `instructions.ts`, `roles.ts` |
| pinned peers, message signatures, own nodes only | impersonation and reach between Organizations | `peers.ts`, `business-message.ts`, NetworkPolicy |
| reconciliation, integrity monitor | a bypassed hook, a lagging mirror, an altered Noto | `reconciliation.ts`, `integrity.ts` |
| lease and startup barrier | decisions on a stale mirror after a BI outage | `LeaseGuard`, `startup-barrier.ts` |

### 8.2 Maker-checker

Maker and checker are always two Users, and nobody decides their own submission. One User holds at most one of the duties
maker, checker, user administration and audit (`roles.ts`, §6.5). Judge a privilege by the person behind it: a role that can
set passwords controls the accounts it touches ([`CODING_STANDARDS.md`](CODING_STANDARDS.md)).

**The one exception, ADR-0024.** A single Bank Operator may cancel an RD Redemption or a secondary DvP before it settles, when five conditions hold: the status allows it, settlement is not final, assets return only to their
owner, no obligation binds another party, and any needed consent exists. The ADR shows how each route meets them. A new
single-Operator route meets all five or goes through the Recovery Console.

### 8.3 Recovery

The **Recovery Engine** (§9.1 to §9.4, ADR-0013) ends every Settlement Attempt: settled, cancelled with assets returned, or
escalated. It reads the atom and locks from the ledger, applies `decide`, and trusts neither its own rows nor a receipt.
After an attempt's deadline and grace period it cancels the atom if any leg is delegated, and returns its own Organization's
locks. It never moves another Organization's assets and never cancels a final atom. `UNKNOWN` means wait and ask, never fail.

The **Recovery Console** (§9.8) is where people watch attempts and incidents. Its manual actions are Instructions that ask
the same engine to run; no route writes an attempt, a lock or an incident's outcome directly.

### 8.4 Reconciliation and the supply invariant

Reconciliation checks the RD supply invariant **T = S + I_p + R_p** (§5.4): the RD technical account in Mock RTGS equals Noto
supply, plus funded issuances not yet minted, plus final burns not yet credited. It also checks every mirror, Series
distribution, Payment Authorization and attempt. Only an unexplained `MISMATCH` raises an incident (§9.5).

| Condition | Automatic response | Lifted by |
|---|---|---|
| unexplained RD mismatch | **conversion pause**: stops new RD Issuance and RD Redemption, nothing else | an Instruction: BI Policy Administrator, then BI Approver |
| unexplained mirror mismatch of a Series | that Series' hook pause | the same |
| mirror behind Noto for good | none; new operations stay blocked | Mirror correction, under maker-checker (§9.7) |
| BI node down or mirror behind | lease lapses; barrier closed; new operations wait | the startup barrier walk reaching `READY` (§9.6) |

Each pause needs a lift of its own: the asset opens once none is left. A BI Policy Administrator may also pause RD conversions,
and, with a BI Approver, a Series. Setting a pause or a freeze is retried until the hook takes it, however often it refuses.

Cancellation, callbacks and recovery stay open under every pause, freeze, lease lapse and status.

### 8.5 Compromised

Every backend compares each Noto's implementation address and bytecode with the pinned baseline. v2 has no upgrade path, so
any change makes the Asset Instance **Compromised** (§8.7, §5.11, ADR-0021). BI suspends it in `AssetRegistry` at once,
without maker-checker, where the public guard refuses the instance's pending atoms, tells the banks, and tries a hook pause. Every
backend refuses new business on it. Returning locked assets stays possible. Two persons at BI then decide: they declare it
Compromised on the ledger, for good, or, if the finding was wrong, return it to service. Each backend reads the contract
again before it does.

### 8.6 Privacy and read sets

A non-party bank and a Besu observer learn no amount, price, holder or Wallet; they can see that a contract was used and when
(§8.2). This comes from where data goes: Noto states reach only the parties and BI, hook state stays in BI's group, and
messages are bilateral. AC-PRIV (§11.5) checks every use case from five perspectives: sender, receiver, BI, non-party bank
and Besu observer ([`apps/backend/s4/perspectives.ts`](apps/backend/s4/perspectives.ts)).

Inside BI, §8.4 limits who reads what: only the BI Supervisor sees the full Notary view, and each such read is audited. In
code this is a route's `access`, an operation's `masked` view, and the narrowed reconciliation findings. A new BI read that
names an owner and an amount needs one of these.

Keep amounts, Wallet ids, credentials and RPC payloads out of logs (§7.7).

### 8.7 Pending security validation

Issue #110 is blocked on an upstream Paladin advisory. Its items are `NOT_TESTED` in the traceability matrix.

## 9. Testing seams

Write a test at the highest seam that can prove the point (§11.2).

| Seam | Covers | Lives in | Runs |
|---|---|---|---|
| **S1** Application API | each backend's HTTP API over the scripted adapters: workflow, roles, maker-checker, messages, recovery, state machines | [`apps/backend/test/`](apps/backend/test/), the services' `test/`, frontend `src/*.test.ts` | `pnpm test`; needs PostgreSQL ([`README.md`](README.md)); CI |
| **S2** Smart contracts | hooks, modules, atom, guards, registry; refusal cases and invariants | [`contracts/test/`](contracts/test/) | `forge test`; CI |
| **S3** Paladin integration | the real adapter and contracts on real nodes: hooks, lock lifecycle, callbacks, BI outage | [`apps/backend/s3/`](apps/backend/s3/) | `pnpm devnet:smoke`, on the host |
| **S4** Multi-Organization E2E | the deployed stacks: all use cases, isolation, privacy, recovery | [`apps/backend/s4/`](apps/backend/s4/) | `pnpm s4:smoke`, on the host |
| **S5** Performance | throughput and latency, non-blocking | not built | not run |

- **The devnet lock.** S3 and S4 share one devnet, so they run only through their scripts, which take a host-wide lock and let
  `vitest` collect those folders. A bare `vitest run` collects S1 alone. Shared and exclusive use, and which files to run
  after a change, are in [`infra/devnet/README.md`](infra/devnet/README.md#ci).
- **Evidence.** [`docs/validation/traceability.md`](docs/validation/traceability.md) has one row per spec criterion with its
  result, test and evidence. S3 and S4 count only with a recorded run; update the row with the evidence.
- CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) also runs lint, typecheck, a contract size check and the
  stale-artifact check.

## 10. Where to look

| To | Start at |
|---|---|
| find a term, a rule or a decision | [`GLOSSARY.md`](GLOSSARY.md); the spec by heading; [`docs/adr/`](docs/adr/) |
| see how modules are wired | [`apps/backend/src/app.ts`](apps/backend/src/app.ts) |
| add an operation under maker-checker | [`operations.ts`](apps/backend/src/operations.ts), then names in [`dfabi-actions.ts`](apps/frontend/src/dfabi-actions.ts) |
| add a route | the flow's `…Routes`; declare `access`; API rules in §7.8 |
| change a Business Role | [`roles.ts`](apps/backend/src/roles.ts), [`navigation.ts`](apps/frontend/src/navigation.ts), §6.5 |
| add or change a ledger call | [`paladin.ts`](apps/backend/src/paladin.ts) and [`scripted-paladin.ts`](apps/backend/test/scripted-paladin.ts) |
| change a contract | [`contracts/src/`](contracts/src/), its test, then `contracts/export-artifacts.sh`; a deployed instance keeps its old code, but for an RD module that [`rd-modules.ts`](apps/backend/src/rd-modules.ts) replaces |
| add a bond behaviour | a new Contract Module version: [`IContractModule.sol`](contracts/src/IContractModule.sol), [`products.ts`](apps/backend/src/products.ts), ADR-0001 |
| add a Business Message type | [`message-types.json`](packages/business-messages/message-types.json), `messageHandlers` in [`message-flows.ts`](apps/backend/src/message-flows.ts) |
| add a multi-step flow | a `RecoveryHandler` in [`recovery.ts`](apps/backend/src/recovery.ts); copy the shape of [`transfers.ts`](apps/backend/src/transfers.ts) |
| debug a stuck settlement | the Recovery Console; then the attempt's `locks`, `atom` and `decide` in [`recovery.ts`](apps/backend/src/recovery.ts) |
| debug a held coupon | [`coupon-events.ts`](apps/backend/src/coupon-events.ts), [`coupon-payments.ts`](apps/backend/src/coupon-payments.ts) |
| debug operations that all wait | the startup barrier and lease: [`startup-barrier.ts`](apps/backend/src/startup-barrier.ts) |
| read a revert | `namedReverts` in [`paladin.ts`](apps/backend/src/paladin.ts) |
| change the schema | a new file in [`apps/backend/migrations/`](apps/backend/migrations/) |
| change configuration | [`config.ts`](apps/backend/src/config.ts), [`infra/local/compose.yaml`](infra/local/compose.yaml), [`infra/s4/s4.sh`](infra/s4/s4.sh) |
| change terms or the BDT document | [`series.ts`](apps/backend/src/series.ts), [`bdt.ts`](apps/backend/src/bdt.ts), [`bdt/README.md`](apps/backend/bdt/README.md) |
| change price or accrued interest | [`packages/convention`](packages/convention/), [`trade-pricing.ts`](apps/backend/src/trade-pricing.ts) |
| build or change a screen | [`DESIGN.md`](DESIGN.md), then [`apps/frontend/src/`](apps/frontend/src/) |
| rotate peer keys or certificates | [`peers.ts`](apps/backend/src/peers.ts), [`README.md`](README.md), §8.8 |
| run or repair the devnet | [`infra/devnet/README.md`](infra/devnet/README.md), [`infra/s4/README.md`](infra/s4/README.md) |

## 11. Known limits and open items

The matrix in [`docs/validation/traceability.md`](docs/validation/traceability.md) is the truth for status; this is the shape
of it. Gate B is not complete: it needs every Core item `PASSED`.

- **`NOT_TESTED`:** the items of #110, blocked on an upstream Paladin advisory; coupon cycles at S4, which pass at S3 only
  ([why](docs/validation/multi-org-e2e.md#not-tested-here)); performance (S5); the Extended items.
- **`INCONCLUSIVE`:** criteria proven in part or at a lower seam than the spec asks. AC-PRIV is one: every use case run at S4
  is clean, and coupons did not run there.
- **Deferred to #124,** the migration to the shared cluster (ADR-0022): Besu account permissioning
  ([record](docs/validation/t24-per-atom-identities.md)) and §10.1 node sizing.
- **Deviations from the Paladin operator's documented model,** forced by one namespace per Organization (ADR-0022,
  [`infra/devnet/README.md`](infra/devnet/README.md#what-runs)): one operator per namespace, the banks' in `attach` mode; BI
  signs each bank node's registry entry; Besu runs outside the operator.
- **Node RPC is wider than §3.3 asks:** the host and each namespace's operator reach it, besides the Organization's own
  backend. T7 (b) is `INCONCLUSIVE` for this reason.
- **Not built:** a correction batch for a registered Coupon Event (batch version 2 on), and compensation of a coupon funding
  whose mint cannot land. Both are noted in the coupon modules.
- **BI is a single point of settlement.** R2 stays `NOT MET` by decision (ADR-0002, ADR-0017).
