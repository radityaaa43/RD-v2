// T35 and AC-N06.1 on the devnet (spec §11.3, §3.6, §3.7): the deployed Noto implementation and its proxy match upstream
// source, and the provenance record is complete for every deployed artifact and matches what runs. Evidence: s3/evidence/.
import { describe, expect, test } from 'vitest';
import { besu, kubectl, paladinOf, runId, saveEvidence, sdk } from './devnet.ts';
import { IMPLEMENTATION_SLOT, provenanceRecord } from './provenance.ts';
import { compileUpstreamNoto, withoutImmutables } from './upstream-noto.ts';

const WAIT_MS = 120_000;

describe('T35: Noto implementation and proxy against upstream source', () => {
  test('the implementation matches upstream v1.0.1-rc.2 compiled with upstream settings, and so does a Noto proxy, separately', async () => {
    const upstream = compileUpstreamNoto();
    const bi = paladinOf('bi');
    const notary = bi.getVerifiers(`${runId}.t35.notary@bi`)[0]!;
    // A disposable Noto instance: the factory deploys every instance as an ERC-1967 proxy of the default implementation.
    const instance = await new sdk.NotoFactory(bi, 'noto')
      .newNoto(notary, { name: `T35 ${runId}`, symbol: 'T35', notary, notaryMode: 'basic' })
      .waitForDeploy(WAIT_MS);
    if (!instance) throw new Error('no Noto instance');
    const slot = await besu<string>('eth_getStorageAt', [instance.address, IMPLEMENTATION_SLOT, 'latest']);
    const implementation = `0x${slot.slice(-40)}`;
    const deployment = JSON.parse(kubectl('bi', 'get', 'smartcontractdeployment', 'noto', '-o', 'json')) as {
      spec: { bytecode: string };
      status: { contractAddress: string };
    };
    const [implementationCode, proxyCode] = await Promise.all([
      besu<string>('eth_getCode', [implementation, 'latest']),
      besu<string>('eth_getCode', [instance.address, 'latest']),
    ]);
    const deployedImmutables = upstream.noto.immutables.map(({ start, length }) =>
      `0x${implementationCode.slice(2 + 2 * start, 2 + 2 * (start + length))}`,
    );
    saveEvidence('T35', {
      test: 'T35',
      runId,
      solc: upstream.solcVersion,
      sourceHashes: upstream.noto.sourceHashes,
      implementation: { address: implementation, operatorDeployment: deployment.status.contractAddress, immutables: deployedImmutables },
      proxy: { address: instance.address, sourceHashes: upstream.proxy.sourceHashes },
    });

    // Implementation: the one the operator deployed as Noto's default, bytecode identical to source, metadata hash included.
    expect(implementation).toBe(deployment.status.contractAddress.toLowerCase());
    expect(`0x${deployment.spec.bytecode.replace(/^0x/, '')}`.toLowerCase()).toBe(upstream.noto.creationBytecode);
    expect(withoutImmutables(implementationCode, upstream.noto.immutables)).toBe(
      withoutImmutables(upstream.noto.runtimeBytecode, upstream.noto.immutables),
    );
    // Its only immutables are UUPS's own address, which proves the code runs where it was deployed.
    for (const value of deployedImmutables) expect(value).toBe(`0x${implementation.slice(2).padStart(64, '0')}`);

    // Proxy, verified separately: OpenZeppelin's ERC1967Proxy exactly, pointing at the verified implementation.
    expect(upstream.proxy.immutables).toEqual([]);
    expect(proxyCode).toBe(upstream.proxy.runtimeBytecode);
  }, 3 * WAIT_MS);
});

describe('AC-N06.1: provenance record on the devnet', () => {
  const baseline = ['PALADIN_SOURCE', 'PALADIN_IMAGE', 'OPERATOR_IMAGE', 'OPERATOR_CHART', 'BESU_IMAGE', 'POSTGRES_IMAGE', 'KUBO_IMAGE'];
  const digest = (image: string) => /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1];

  test('the record of spec §3.7 is complete for every deployed artifact and matches the pinned baseline', async () => {
    for (const name of baseline) expect(process.env[name], `${name}: run with pnpm devnet:smoke`).toBeTruthy();
    const record = await provenanceRecord();
    saveEvidence('provenance', record);

    // Runtime: every running container is one of the pinned images, by digest, and every pinned image runs.
    const pinned = ['PALADIN_IMAGE', 'OPERATOR_IMAGE', 'BESU_IMAGE', 'POSTGRES_IMAGE', 'KUBO_IMAGE'].map((n) => digest(process.env[n]!));
    const running = record.runtime.images.map((i) => digest(i.image));
    expect(running.every((d) => d && pinned.includes(d))).toBe(true);
    expect(pinned.every((d) => running.includes(d))).toBe(true);
    expect(record.runtime.paladinSource).toMatch(/\/commit\/[0-9a-f]{40}$/);

    // Dependency.
    expect(record.dependency.sdk).toBe('@lfdecentralizedtrust/paladin-sdk@1.0.1-rc.2');
    expect(record.dependency.lockfile.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.dependency.compilers.upstreamPaladin.solc).toMatch(/^0\.8\.30\+commit\./);
    expect(record.dependency.compilers.rdV2).toMatchObject({
      solc: '0.8.28',
      settings: { evmVersion: 'shanghai', optimizer: { enabled: true, runs: 200 } },
    });

    // Contract and deployment: every SmartContractDeployment, live on this chain, with every §3.7 field.
    expect(record.contracts.length).toBeGreaterThan(0);
    for (const c of record.contracts) {
      expect(c.deployment, c.name).toMatchObject({ chainId: 1337, status: '0x1' });
      expect(c.deployment.block.hash, c.name).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.runtimeBytecodeHash, c.name).toMatch(/^0x[0-9a-f]{64}$/);
      expect(c.creationBytecodeHash, c.name).toMatch(/^sha256:/);
      expect(c.abiHash, c.name).toMatch(/^sha256:/);
      expect(c.source.commit, c.name).toMatch(/^[0-9a-f]{40}$/);
      // Only the generated Poseidon libraries carry no compiler metadata.
      if (!c.name.startsWith('zeto-poseidon-')) expect(c.compiler?.metadataHash, c.name).toMatch(/^0x1220[0-9a-f]{64}$/);
    }

    // Proxy: each points at a recorded, deployed implementation.
    expect(record.proxies.map((p) => p.name).sort()).toEqual(['noto-factory-proxy', 'pente-factory-proxy', 'zeto-factory-proxy']);
    for (const p of record.proxies) {
      expect(p.implementationContract, p.name).toBe(p.name.replace(/-proxy$/, ''));
      expect(p.implementationBytecodeHash, p.name).toMatch(/^0x[0-9a-f]{64}$/);
    }

    // Asset binding: every Asset Instance an S3 deployment saga registered, with its AssetRegistry, its hook group and
    // Noto (proxy and implementation verified separately) and its hook, each deployed on this chain.
    expect(record.assetBindings.length).toBeGreaterThan(0);
    const deployed = { chainId: 1337, address: expect.stringMatching(/^0x[0-9a-f]{40}$/), transaction: expect.stringMatching(/^0x[0-9a-f]{64}$/) };
    const notoImplementation = record.contracts.find((c) => c.name === 'noto')!.deployment.address.toLowerCase();
    for (const b of record.assetBindings) {
      expect(b, b.instanceId).toMatchObject({
        instanceId: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        moduleVersion: expect.stringMatching(/^RdCoreHook@0x[0-9a-f]{64}$/),
        termsManifestCid: expect.stringMatching(/^b[a-z2-7]{58}$/),
        registry: { deployment: deployed, runtimeBytecodeHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
        registration: { transaction: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
        group: { deployment: deployed, implementationBytecodeHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
        noto: { deployment: deployed, implementationBytecodeHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
        hook: { address: expect.stringMatching(/^0x[0-9a-f]{40}$/), group: b.group.deployment.address },
      });
      // A suspended or COMPROMISED instance may be one whose implementation changed (spec §8.7): the record shows the change.
      if (b.status !== 'COMPROMISED' && !b.suspended) expect(b.noto.implementation, b.instanceId).toBe(notoImplementation);
    }
  }, 5 * WAIT_MS);
});
