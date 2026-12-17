# Performance Baseline, Mandatory Runtime Configuration and Settlement Capacity Model

v2's capacity is limited by BI's Paladin node, not by gas or Besu. BI coordinates every Noto operation one at a time per Asset Instance, and RD is the shared cash leg of every DvP. One Noto instance sustains about 15–16 TPS and peaks at 22.5–25.8 TPS (measured on the existing cluster), which puts the network near 5 DvP per second sustained, 8 at peak, with finality in about 8–12 seconds. Those DvP figures are conditional estimates. They assume `createTransferLock`, which locks and prepares in one Noto operation; with separate lock and prepare steps, as decided for primary and secondary settlement, sustained capacity drops to about 4 per second. `createTransferLock` is the preferred implementation only once a test proves policy enforcement, prepared commitment, cancellation and recovery are unchanged. Every performance figure in the spec carries its evidence class: measured live, measured offline or estimated.

The cluster's `sequencerManager` tuning (`stateTimeout: 60s`, `maxInflightTransactions: 2000`, `blockRange: 100000`, `maxDispatchAhead: 200`) and its node sizing (Paladin 4 CPU / 8 GiB, Besu 3 CPU / 6 GiB) are the mandatory minimum for v2 nodes: on defaults a Noto instance caps near 12 TPS and the RD hook group can stall. There is no numerical performance SLA, so load tests do not block the spec, though any integrity, atomicity or confidentiality failure they reveal does. Atoms keep storing their cancellation calldata.

## Considered Options

- **Default Paladin settings**: rejected; measured caps near 12 TPS per Noto instance and a stalled RD hook group under load.
- **Store a hash of the cancellation calldata**: rejected for v2; cancellation would depend on someone still holding the payload during recovery, a trade-off to weigh against R2 first.
- **Make the benchmark figures a latency SLA**: rejected; they come from one benchmark, and other runs showed higher p99.

## Consequences

- Concurrent Series share BI's node; behavior past about 24 busy Asset Instances is unknown until measured.
