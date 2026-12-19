# Coding standards

Read during review. Each rule is a judgement call that no automated check covers; mechanical rules live in `pnpm lint`.

## Privilege

Privilege rules bind people, not accounts. A role that can create credentials, set passwords or grant roles controls every account it touches, so check segregation of duties, maker-checker and "nobody acts on itself" against that role acting through those accounts.

A route that lets one Operator cancel or recover alone meets ADR-0024's five conditions, cited in its code or in ADR-0024's table. Otherwise it goes through the Recovery Console under maker-checker.

## Ledger calls and time

- An idempotency key comes from an id that is unique across every deployment, such as a UUID or a ledger id. A business reference, such as a Tranche ref, repeats across fresh databases on the same ledger.
- A reverted private transaction keeps its idempotency key for good. A write a poll repeats goes through `ledgerWrite` or the Recovery Engine, never to the adapter under a fixed key.
- One decision reads the clock once and passes that instant down. Two reads in one tick let a deadline fall between them.
- A test that moves balances takes the same lock as the production code that moves them.

## Infrastructure

Every `kubectl` and `helm` call names its context (`--context`, `--kube-context`), directly or through a wrapper. A script acting on the current context can reach the shared cluster, which RD-v2 never touches.

## Frontend

Every screen follows `DESIGN.md`: component anatomy, sizes, sentence case, and **GLOSSARY.md** terms in visible text. Show people names, not identifiers (a Business Role's name, not its code).
