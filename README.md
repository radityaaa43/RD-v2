# RD-v2

Decentralized Rupiah Digital (RD) and DFABI sandbox on Paladin (Noto + Pente) over the existing Besu network of
[Rupiah-Digital-Eksplorasi](https://github.com/KPID-poc/Rupiah-Digital-Eksplorasi) (`platforms/besu-paladin`).
Each bank runs its own frontend, app DB and Paladin node; policy runs in Pente private contracts as Noto hooks.

Use cases: BI issues RD; BI issues DFABI (SRBI, SBN) to itself; BI awards DFABI to banks (DvP); RD transfer; DFABI
transfer; coupon payment; redemption; maturity; BI asset factory (pick an asset type in the UI, deploy it).

Status: implementation (walking skeleton). Specification: [`docs/spec/sandbox-rd-dfabi-specification-v2.md`](docs/spec/sandbox-rd-dfabi-specification-v2.md). Research: [`docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md`](docs/research/2026-12-17-rd-dfabi-sandbox-v2-research.md)
(repo paths in it refer to Rupiah-Digital-Eksplorasi).

## Layout

One TypeScript monorepo (pnpm workspaces), one backend image and one frontend image for every Organization (spec §3.1).

| Path | Holds |
|---|---|
| `apps/backend` | Fastify backend: API under `/v1`, OpenAPI 3.1 at `/v1/openapi.json`, RFC 9457 errors, cursor pagination |
| `apps/frontend` | React + Vite console; calls only its own backend's relative `/v1` URLs, by polling |
| `infra/local` | Docker Compose file for the local BI, Bank BRI, Bank Mandiri and Bank BCA stacks |
| `infra/devnet` | isolated kind devnet with Besu and a Paladin node per Organization, for S3 tests ([README](infra/devnet/README.md)) |
| `infra/s4` | local four-Organization deployment in that cluster, one namespace per Organization, for S4 tests ([README](infra/s4/README.md)) |
| `contracts` | Solidity, built and tested with Foundry outside the pnpm workspace: the RD core hook and `AssetRegistry`; S2 tests (spec §11.2) |
| `services/mock-rtgs` | Mock RTGS: its own Fastify service, PostgreSQL and API contract (OpenAPI at `/v1/openapi.json`); Giro Accounts, BI's RD technical account, the Government and BI Monetary Operations accounts, seeded; debit, credit and reversal keyed by Conversion Reference |
| `services/mock-detp` | Mock D-ETP: its own Fastify service, PostgreSQL and API contract (OpenAPI at `/v1/openapi.json`); Auctions, bids and Awards (spec §5.5): bid window, eligible banks, Denomination multiples, Award limits and pricing method, maker-checker on Awards |
| `packages/`, `tests/` | shared packages and cross-seam tests; created when a ticket needs them |

Each backend reads its Organization configuration from the JSON file named by `ORGANIZATION_CONFIG`
(examples: `infra/local/organizations/`): identity, role (`bi` or `bank`) and Wallets with their Signing Identities.
A bank needs exactly one `rd.settlement` and one `dfabi.holding` Wallet, BI one `rd.treasury` and one `custodian`;
further Wallets are free. The `bi` role switches on the BI-only modules; a bank backend refuses them with `403`.
`CHAIN_ID` (required) is the EIP-712 chain id of every commitment; with `BESU_URL` set, the backend refuses to start when it is not its own Besu node's `eth_chainId`.
Other settings: `DATABASE_URL`, `PORT`, `LOG_LEVEL`, `PALADIN_URL` (JSON-RPC of this Organization's own Paladin node), `BESU_URL` (JSON-RPC of its own Besu node, read only, for the Noto implementation integrity check of spec §8.7; without it no check runs), and `SEED_USER_PASSWORD`, which seeds one User per Business
Role, named after the role (local development only). BI's backend reaches Mock RTGS at `MOCK_RTGS_URL` with the bearer token
`MOCK_RTGS_TOKEN`, only through its adapter (`apps/backend/src/mock-rtgs.ts`); a bank backend never builds it. Mock RTGS reads
`DATABASE_URL`, `MOCK_RTGS_TOKEN`, `PORT` and `LOG_LEVEL`. Mock D-ETP is reached the same way at `MOCK_DETP_URL` with
`MOCK_DETP_TOKEN` (`apps/backend/src/mock-detp.ts`); it reads `DATABASE_URL`, `MOCK_DETP_TOKEN`, `PORT` and `LOG_LEVEL`.

Every `/v1` route declares who may call it; the backend refuses everything else. Users sign in at `POST /v1/session`
and send the session's CSRF token as `x-csrf-token` on every write.

## Develop

Requires Node 22.18+, pnpm (`corepack enable`) and Docker.

```sh
pnpm install
pnpm stack:up      # BI on http://localhost:8080, Bank BRI :8081, Bank Mandiri :8082, Bank BCA :8083, each with its own PostgreSQL;
                   # sign in as e.g. bank.operator / local-only-password
pnpm stack:down
```

Checks, as CI runs them on every pull request:

```sh
docker run -d --name rdv2-testdb -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:17-alpine
pnpm lint && pnpm typecheck && pnpm test
```

Backend, Mock RTGS and Mock D-ETP tests create a throwaway database per stack on `TEST_DATABASE_URL`
(default `postgres://postgres:postgres@localhost:55432/postgres`). A run drops its databases once,
after its last test (`services/mock-rtgs/test/databases.ts`); a run killed midway leaves them behind.

Contracts (needs [Foundry](https://getfoundry.sh) and `git submodule update --init`):

```sh
cd contracts && forge fmt --check && forge build --deny warnings && forge test
```

The backend reaches its own Paladin node only through the Paladin adapter (`apps/backend/src/paladin.ts`), at
`PALADIN_URL`; `pnpm lint` refuses the Paladin SDK in any other application code. S1 tests use
`apps/backend/test/scripted-paladin.ts` in its place. S3 tests (`apps/backend/s3`) run against the local devnet and may use
the SDK directly, for example to deploy contracts:

```sh
pnpm devnet:up && pnpm devnet:smoke   # see infra/devnet/README.md; pnpm devnet:down removes it
pnpm s4:up && pnpm s4:smoke           # S4 on the running devnet; see infra/s4/README.md
```

Business Messages between Organizations (spec §7.2, ADR-0019) arrive on a second listener, `PEER_PORT`, over mTLS. Each
Organization pins every peer's certificates and signing keys in its own peer directory (`PEERS_CONFIG`, a JSON list read
by `apps/backend/src/peers.ts`); there is no shared CA. The listener also needs `TLS_KEY_FILE`, `TLS_CERT_FILE`,
`MESSAGE_SIGNING_KEY_FILE` (an Ed25519 PKCS#8 PEM, never a ledger Signing Identity) and `MESSAGE_SIGNING_KEY_ID`. The
envelope schema, message type schemas and cross-Organization test vectors are in `packages/business-messages`.

Peer trust changes (a new, rotated or revoked certificate or signing key) are approved out of band, by the Organizations'
own change control, before they reach a backend (spec §8.8): the backend takes the peer file it is given as approved. To
apply an approved change, replace the file and send the backend `SIGHUP`; it reloads the directory and keeps the previous
one if the new file does not parse.

The local BI and Bank BRI stacks exchange Business Messages on the Compose network `peering`. `pnpm stack:up` first runs
`infra/local/generate-peers.ts`, which makes each of them a self-signed certificate, an Ed25519 signing key and a peer file
pinning the other, in `infra/local/peers/` (gitignored; kept between runs; local development keys only). To see a
registered message type travel: at BI (http://localhost:8080) propose a Business Calendar change as `bi.operator` and approve it as
`bi.approver`; Bank BRI (:8081) then holds the version, and BI's version shows `bri` among the banks that acknowledged it.
A Business Message the recipient refused for good (`400`, `409` or `422`) stays in the outbox as failed; an Operator resends
it with `POST /v1/outbox-messages/{messageId}/resend` once the cause is fixed. Any other answer, or none, is retried with
backoff, after asking the recipient whether it already holds the message.

BI's deployment saga verifies every new Noto against the approved Noto implementation from the platform baseline (spec §3.6):
`NOTO_IMPLEMENTATION` (its address) and `NOTO_IMPLEMENTATION_CODEHASH` (keccak256 of its runtime bytecode), read through
BI's own Besu node at `BESU_URL`.
