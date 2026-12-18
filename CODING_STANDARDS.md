# Coding standards

Read during review. Each rule is a judgement call that no automated check covers; mechanical rules live in `pnpm lint`.

## Privilege

Privilege rules bind people, not accounts. A role that can create credentials, set passwords or grant roles controls every account it touches, so check segregation of duties, maker-checker and "nobody acts on itself" against that role acting through those accounts.

## Frontend

Every screen follows `DESIGN.md`: component anatomy, sizes, sentence case, and **GLOSSARY.md** terms in visible text. Show people names, not identifiers (a Business Role's name, not its code).
