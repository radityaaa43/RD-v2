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
- A module that replaces one with open entries must bring them over. The first versions take over from none, so this is designed with the first replacement.
- RD locks are created together with their spend, in one step. A lock can afterwards only be prepared back to its owner.
