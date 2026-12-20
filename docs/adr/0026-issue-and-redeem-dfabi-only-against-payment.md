# Issue and Redeem DFABI Only Against Payment

A unit of DFABI comes into being for one reason, the payment of its Award, and ends for one reason, the payment of what it is worth. The hook of the Series enforces both. BI holds no inventory and has no key that issues or burns alone.

**Issuance.** The hook refuses a direct mint. `bi.policy.admin` records an Award: winner, paying Wallet, Nominal, cash, deadline. `bi.approver` approves exactly those terms, or rejects them so they can be recorded again. `bi.dfabi.minter` then prepares a mint-lock that must match the Award, which takes its room in the Tranche. The bank locks its RD and hands it to the atom first. As it does, the RD hook records a fingerprint of that payment on Besu. The Series' hook hands its mint-lock only to an atom that holds and will spend the RD lock with the fingerprint of this very Award, so the units exist in the transaction that pays for them. The fingerprint hides the amount and contains the token, so one payment never serves two Series.

An Award has one deadline, which its atom shares and Besu checks: at the lock, at the hand-over and at execution. Before it nobody at BI can drop an unpaid Award, and an atom that was cancelled leaves the Award to be tried again. After it one key cancels the mint-lock, which is still with the hook's own group, and the Award is dead.

**Redemption.** The bank does nothing. Once trading is closed, the module takes the list of holders and the hook sets their units aside. `bi.dfabi.redemption` then burns one holder's units, exactly as listed and once. In the same Besu transaction the hook runs the atom that pays that holder. The factory makes a redemption atom that only the group of the Series can run, so there is no payment without the burn and no burn without the payment. A call or a put is such an event with a date of its own. It needs two keys, because it ends a holding before the date the bank bought.

**Who is paid.** The key that lists coupons and redemptions does not choose the payee. `bi.policy.admin` registers, for each holder, the RD Wallet it is paid in, and the module refuses a list with any other. The RD module independently refuses a Wallet that policy never made eligible. A key per payment would also have worked, but coupons must stay automatic.

**Rules that change** are in one module per Series, `CashflowModule`, replaceable by two keys like the RD modules (ADR-0025): Tranche caps, what a lock may be for, where BI may set units aside, and cash-flow events. It knows no product. Interest, instalments, capitalised interest, write-downs and redemptions are events with amounts, and a factor says how much of the Nominal is still owed. A second Tranche reopens a Series.

**Stopping a Series.** A pause in the hook, and the suspended flag in the registry, stop everything new and can be lifted. Redemption and payments go on, because what is owed does not wait for an incident. `COMPROMISED` is for good and takes a second key: the approver can declare it only for an instance that another key has already stopped.

## Considered Options

- **Mint to a custodian, then DvP from inventory** (ADR-0008): replaced; units existed before anyone paid, one key could issue them, and what was not sold had to be burned by hand.
- **Trust the factory alone**: rejected; it proves the code of an atom, not what the atom holds. An atom with only the issuance in it would have passed.
- **Keep the holder's burn-lock for Redemption** (ADR-0011): replaced; a bank that did not act kept the Series open, and the burn still needed BI's payment.
- **One module per product**: rejected; the products differ in amounts and dates, not in rules.

## Consequences

- BI can end a bank's holding without the bank. It is bounded by the contract to redemption: the listed units, the event's date, and the payment to the listed beneficiary in the same transaction. BI still never moves units to anyone else.
- Two officers acting together can still record an Award that no auction produced. Daily comparison of auction results, units issued and RD received has to find it.
- One bank without a registered RD Wallet would stop a whole list. The backend therefore registers the Wallet with the bank's eligibility, and refuses a bank that has no eligible RD Wallet.
- Besu does not check that an atom issues anything, so an atom with only the payment would harm the bank. Each bank checks its atom before it hands RD over, and must hand over first.
- Units in an open lock cannot be set aside. They hold up nobody else: a later event redeems them. A Series does not retire before its last unit is burned, so a holder left off the list is noticed.
- The core keeps about 1 KB under the contract size limit. New rules go into the module.
