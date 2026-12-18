# Coding standards

Read during review. Each rule is a judgement call that no automated check covers; mechanical rules live in `pnpm lint`.

## Privilege

Privilege rules bind people, not accounts. A role that can create credentials, set passwords or grant roles controls every account it touches, so check segregation of duties, maker-checker and "nobody acts on itself" against that role acting through those accounts.

## Infrastructure

Every `kubectl` and `helm` call names its context (`--context`, `--kube-context`), directly or through a wrapper. A script acting on the current context can reach the shared cluster, which RD-v2 never touches.

## Frontend

Every screen follows `DESIGN.md`: component anatomy, sizes, sentence case, and **GLOSSARY.md** terms in visible text. Show people names, not identifiers (a Business Role's name, not its code).
