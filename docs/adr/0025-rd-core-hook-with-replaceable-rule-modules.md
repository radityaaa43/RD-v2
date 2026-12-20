# RD Core Hook with Replaceable Rule Modules

RD never matures, so unlike a Series it has no later instance that could carry a corrected contract. Its hook is therefore split. The core keeps what must hold for as long as RD circulates: supply, balances, locks, single-use Conversion References, the Noto calls and BI's keys. Three modules in the same Pente group answer every question that may change: `RdPolicy` (limits, eligibility, pauses, market and frozen Wallets), `RdObligation` (who may debit a Wallet and for what) and `RdServicing` (RD set aside for coupons and principal, and the single-use authorizations that pay it out). The core calls a module; a module never calls Noto or Besu itself.

A module is replaced without touching RD in circulation. `bi.policy.admin` proposes, `bi.approver` confirms the same module and time, and Besu refuses the replacement before that time, because Pente has no trustworthy clock. The new module must accept the take-over in the same transition, or the old one stays. The core's keys are replaceable too, by two of three governing keys, the new key accepting the role itself.

What an operation is for is a name in `bytes32`, not a list in the contract. Policy decides per name which rules apply, and an unknown name moves nothing. Limits meant for banks' trading do not stop a coupon, principal or the issuer's proceeds; a suspended Wallet starts nothing of its own but is still paid and still pays what it owes; a pause or a frozen Wallet stops every new operation, and cancellation and recovery stay open under all of them.

BI debits a bank only under terms the bank signed: amount, payee, period, priority. The obligation module checks the terms and the order. The period and the single use are recorded on Besu by `MandateGuard`, outside the module, so a replacement cannot bring a used permission back. A lock is handed only to an atom of an admitted factory, or to the redemption delegate for a burn-lock.

## Considered Options

- **Withdraw all RD and issue it again under a new hook**: rejected; every correction would need every bank to redeem, and open settlements to end first.
- **Upgradeable proxy for the whole hook**: rejected; one key change could then rewrite balances, supply and used references. The split limits a replacement to rules.
- **Keep one contract**: rejected; it had 1.7 KB left under the contract size limit, with no room for new uses of RD.

## Consequences

- The core and the interfaces in `IRdModules.sol` are permanent. A later module brings new rules, never new signatures.
- A module is still code that BI trusts: a wrong one can refuse valid payments or allow a debit. It cannot mint without a reference, change a balance outside a Noto call, or let BI debit twice under one permission.
- A module that replaces one with open entries must bring them over.
- A module cannot list what is in another one's mapping, so a new `RdPolicy` is deployed with the list of Wallets it takes over, and reads every value of each from the module in use, in the transition that installs it. Nobody types a value in. From the second version on the module lists its Wallets and the next one refuses a list that lacks one. The first version cannot, so the backend builds the list from the policy versions: each change is one version, and a record that holds every version up to the ledger's holds every Wallet. A record that differs from the ledger prepares nothing.
- While an approved replacement waits for its time, the policy takes no Wallet that is not on that list. Every other change goes on.
- The banks are told at least the notice period before a module takes over (`MODULE_NOTICE_MS`, 24 hours by default): in the transaction of the approval, not once the hook agreed, so that a slow ledger shortens nobody's notice. A replacement is called off by two persons; the hook then holds a proposal of the module in use, so that the key that installs modules has nothing left to install.
- The backend reads both modules after the replacement. When they differ, twice in a row, or the hook holds another module, it opens an incident and pauses RD by itself: wrong limits would hold for all RD, and a pause can be taken back. Two persons lift it.
- RD locks are created together with their spend, in one step. A lock can afterwards only be prepared back to its owner.
