# Decentralized Application Architecture per Organization

Each Organization runs its own deployment of one shared codebase: frontend, backend, PostgreSQL and an IPFS node in its own namespace, next to its own Paladin node; the only shared runtime is the Besu network (and the private IPFS swarm). There is no shared application database, backend, identity provider or message broker. BI-only modules (Product and Series management, conversion, policy administration) are switched on by deployment configuration and enforced by backend authorization. Mock RTGS and Mock D-ETP are separate services in BI's environment behind adapters, so real systems can replace them; banks reach them only through BI's backend.

Organizations exchange off-ledger instructions (Awards, secondary trade matching, coupon instructions) as signed Business Messages, backend to backend over mTLS, with replay protection, idempotency and a PostgreSQL outbox and inbox; the message-signing key is separate from every ledger Signing Identity. A Business Message never counts as settlement: each backend learns ledger state from its own node's receipt and event listeners, reconciles against Noto, and records success only after finality, never from a receipt alone. Users sign in with local accounts per Organization; the backend maps User to Business Role to authorized operation to Signing Identity and sets `from` itself, while ledger keys stay in the Paladin key manager.

## Considered Options

- **One central application for all Organizations (as Lensa is today)**: rejected; it would make BI's application a single point of control and failure, contrary to infrastructure decentralization.
- **Paladin privacy-group messaging (`pgroup_sendMessage`)**: rejected for business messages; it needs extra bilateral groups and rides a transport whose peer checks are still under test.
- **Shared broker or central identity provider**: rejected; both reintroduce a shared component.

## Consequences

- Every backend owns its outbox, inbox, listener checkpoints and reconciliation; recovery is per Organization.
- Deployment compatibility with, and capacity of, the existing clusters must be validated before implementation.
