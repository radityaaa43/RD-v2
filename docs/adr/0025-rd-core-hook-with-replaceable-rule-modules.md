# RD Core Hook with Replaceable Rule Modules

RD never matures, so unlike a Series it has no later instance that could carry a corrected contract. Its hook is therefore split. The core keeps what must hold for as long as RD circulates: supply, balances, locks, single-use Conversion References, the Noto calls and BI's keys. Three modules in the same Pente group answer every question that may change: `RdPolicy` (limits, eligibility, pauses, market and frozen Wallets), `RdObligation` (who may debit a Wallet and for what) and `RdServicing` (RD set aside for coupons and principal, and the single-use authorizations that pay it out). The core calls a module. A module never calls Noto, and the only public contract it may call is `MandateGuard`, which proves a time and a single use on Besu.

A module is replaced without touching RD in circulation. `bi.policy.admin` proposes, `bi.approver` confirms the same module and time, and Besu refuses the replacement before that time, because Pente has no trustworthy clock. The new module must accept the take-over in the same transition, or the old one stays. The core's keys are replaceable too, by two of three governing keys, the new key accepting the role itself.

What an operation is for is a name in `bytes32`, not a list in the contract. Policy decides per name which rules apply, and an unknown name moves nothing. Limits meant for banks' trading do not stop a coupon, principal or the issuer's proceeds; a suspended Wallet starts nothing of its own but is still paid and still pays what it owes; a pause or a frozen Wallet stops every new operation, and cancellation and recovery stay open under all of them.

BI debits a bank only under terms the bank signed: amount, payee, period, priority. The obligation module checks the terms and finds the entry whose turn it is: class, then priority, then entry. BI's operator starts a payment and can neither pass an entry over nor end one before its period did. An entry that has not started, that ended or whose payee may not receive it now holds nothing up; that the payer is short of RD does. A bank pays by itself only what goes before all it has waiting.

RD locked for a DvP counts towards what its payee may hold, so the lock needs the payee's signature over payer, amount and deadline. After the deadline, proven on Besu, the payee may withdraw it: the lock then counts for nothing, and the payer hands over no other until it took that one back. An Award is paid to BI, which signs nothing. The period and the single use are recorded on Besu by `MandateGuard`, outside the module, so a replacement cannot bring a used permission back. A lock is handed only to an atom of an admitted factory, or to the redemption delegate for a burn-lock.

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
- `RdObligation` repeats what `RdPolicy` asks of a payee, to leave out entries that cannot be paid now. A rule that changes in one changes in the other; a contract test compares them.
- `RdObligation` takes the list of Wallets from the policy module, so the first `RdPolicy` is replaced before the first `RdObligation`, and that one only while no debit waits in it.
- From the release of a build that signs acceptances until its `RdObligation` is in use, the earlier module refuses the RD lock of a secondary DvP: the module is replaced in the same maintenance as the build. That holds only while no RD is in real use. From then on every build has to work with the module in use and with the one that follows: the notice before a replacement is a day, and the banks do not release on the same one.
- The hour at which a waiting transfer is rejected is BI's, the same for every bank (`RD_SERVICE_CLOSES`). A bank signs up to it, and BI's backend queues nothing that would wait longer. BI also decides of which purposes a transfer may be urgent (`RD_URGENT_PURPOSES`); both are the backend's rules, not the module's.
- BI's backend tells the payer why its transfer waits. Where the reason is the payee, it says only that the payee cannot receive RD now, never a balance or a limit.
- RD locks are created together with their spend, in one step. A lock can afterwards only be prepared back to its owner.
