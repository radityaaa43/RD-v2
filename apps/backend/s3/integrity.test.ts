// S3 (spec §11.2): implementation integrity monitoring and the COMPROMISED status (§8.7, §5.11, #103) on the devnet. BI's
// and Bank BRI's backends each check a real RD Noto proxy through their own Besu node; a contract deployed into the active
// hook group around BI's backend (RR-05, RR-08) then upgrades Noto through the group, which is its notary. T12-A, T12-B
// (S3 path), B-COMP (S3). Each run deploys its own AssetRegistry, guard and factory, so runs never meet.
import { TransactionType } from '@lfdecentralizedtrust/paladin-sdk';
import { id as keccakText, Interface, keccak256, type InterfaceAbi } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from '../test/peer-stack.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, besu, deployContracts, fixture, fn, type LedgerContracts, leaseForTheRun, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;
const client = paladinOf('bi');

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 2,
  mockRtgsConversionAccount: 'MOCK-RTGS-BI-RD-CONVERSION',
  businessCalendar: 'IDJA-2026-v1',
};

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

type Abi = Parameters<typeof client.ptx.sendTransaction>[0]['abi'];
type Receipt = { success: boolean; transactionHash: string; contractAddress?: string; domainReceipt?: { receipt?: { contractAddress?: string } } };

/** A public transaction from a Signing Identity on BI's node, by its receipt. */
async function sendPublic(from: string, input: { abi: unknown; to?: string; function?: string; bytecode?: string; data: Record<string, unknown> | unknown[] }) {
  // An array is positional input, for functions with unnamed parameters.
  const id = await client.ptx.sendTransaction({ type: TransactionType.PUBLIC, from, function: '', ...input, abi: input.abi as Abi, data: input.data as Record<string, unknown> });
  return (await client.pollForReceipt(id, minutes(2), true)) as Receipt;
}
const address = (verifier: string) => client.ptx.resolveVerifier(verifier, 'ecdsa:secp256k1', 'eth_address');

describe('implementation integrity monitoring on the devnet', () => {
  const biPaladin = paladinAdapter(bi.paladinUrl);
  let contracts: LedgerContracts;
  let registry: string;
  let biStack: Awaited<ReturnType<typeof startStack>>;
  let bankStack: Awaited<ReturnType<typeof startStack>>;
  let operator: Session;
  let briOperator: Session;
  let deployed: { id: string; instanceId: string; status: string; failure: string | null; noto: string; hook: string; group: string; steps: { step: string; verification: Record<string, unknown> }[] };
  const evidence: Record<string, unknown> = { tests: ['T12-A', 'T12-B', 'B-COMP'], runId: run };

  beforeAll(async () => {
    contracts = await deployContracts('integrity', leaseForTheRun);
    registry = contracts.assetRegistryAddress;
    const configured = { ...contracts, registryPollMs: 2000, integrityPollMs: 2000, notoBaseline: await approvedNotoBaseline() };
    // The banks BI notifies are its peers; none runs here, so each notice stays in the outbox.
    const peers = createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1')));
    biStack = await startStack('bi', { paladin: biPaladin, ipfs: ipfsAdapter(bi.ipfsUrl), besu: besuAdapter(bi.besuUrl), peers }, configured);
    bankStack = await startStack('bank', { paladin: paladinAdapter(bri.paladinUrl), besu: besuAdapter(bri.besuUrl) }, configured);
    operator = await biStack.signIn('bi.operator');
    briOperator = await bankStack.signIn('bank.operator');
    const approver = await biStack.signIn('bi.approver');

    const { id } = (await biStack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await biStack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    deployed = await until(
      async () => (await biStack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(deployed).toMatchObject({ status: 'ACTIVE' });
  }, minutes(15));
  afterAll(async () => {
    saveEvidence('T12-B', evidence);
    await Promise.all([biStack?.stop(), bankStack?.stop()]);
  });

  const seenBy = (stack: typeof biStack, session: Session) => async () =>
    (await stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: session.cookies })).json().items?.find(
      (r: { instanceId: string }) => r.instanceId === deployed.instanceId,
    );
  const atBi = () => seenBy(biStack, operator)();
  const atBri = () => seenBy(bankStack, briOperator)();
  const transfer = { operation: 'rd.transfer', payload: { recipient: 'mandiri', amount: '100' } };

  test('every backend baselines the Noto proxy from its initialization at deployment', async () => {
    const verified = deployed.steps.find((s) => s.step === 'verify-noto')!.verification.implementation as string;

    for (const at of [atBi, atBri]) {
      const seen = await until(at, (r) => r?.integrityStatus === 'CLEAN', minutes(2));
      expect(seen.baselineImplementation).toBe(verified.toLowerCase());
      expect(seen.baselineCodeHash).toBe(keccak256(await besu<string>('eth_getCode', [verified, 'latest'])));
    }
    evidence.baseline = { implementation: verified, codeHash: (await atBi()).baselineCodeHash };
  }, minutes(3));

  // B-COMP's pending atom exists before the compromise: a Primary Award-shaped atom on this instance over a Noto-shaped lock.
  const atom = { address: '', lockLedger: '', lockId: keccakText(`${run}/lock`), owner: '', executor: `${run}.atom.executor`, canceller: `${run}.atom.canceller` };
  const lockLedger = fixture('RestrictedAtomBase.sol', 'LockLedger');
  const atomAbi = fixture('RestrictedAtom.sol', 'RestrictedAtom').abi;
  const guardAbi = fixture('SettlementDeadlineGuard.sol', 'SettlementDeadlineGuard').abi;

  test('a pending atom of the instance, with a lock delegated to it, exists before any change', async () => {
    const factory = fixture('RestrictedAtomFactory.sol', 'RestrictedAtomFactory');
    const deployer = `${run}.b-comp.deployer`;
    atom.lockLedger = (await sendPublic(deployer, { abi: lockLedger.abi, bytecode: lockLedger.bytecode, data: {} })).contractAddress!;
    const owner = `${run}.b-comp.owner`;
    atom.owner = await address(owner);
    const [executor, canceller] = await Promise.all([address(atom.executor), address(atom.canceller)]);
    const ledger = new Interface(lockLedger.abi as InterfaceAbi);

    // Only an executor of the atom may create it.
    const created = await sendPublic(atom.executor, {
      abi: factory.abi,
      to: contracts.atomFactoryAddress,
      function: 'create',
      data: {
        settlement: { kind: 0, seriesInstance: deployed.instanceId, rdInstance: deployed.instanceId, deadline: Math.floor(Date.now() / 1000) + 3600, tradeCommitment: keccakText(run) },
        // The factory takes legs on the instances' own Noto only; the guard refuses this atom before it would spend.
        legs: [{ contractAddress: deployed.noto, callData: ledger.encodeFunctionData('spendLock', [atom.lockId, '0x', '0x']) }],
        releases: [{ contractAddress: atom.lockLedger, lockId: atom.lockId, callData: ledger.encodeFunctionData('cancelLock', [atom.lockId, '0x', '0x']) }],
        executors: [executor, canceller],
        cancellers: [canceller],
      },
    });
    const logs = (await besu<{ logs: { topics: string[]; data: string }[] }>('eth_getTransactionReceipt', [created.transactionHash])).logs;
    const factoryInterface = new Interface(factory.abi as InterfaceAbi);
    atom.address = logs.map((l) => factoryInterface.parseLog(l)).find((l) => l?.name === 'AtomDeployed')!.args[0] as string;
    await sendPublic(owner, { abi: lockLedger.abi, to: atom.lockLedger, function: 'createLock', data: { lockId: atom.lockId, owner: atom.owner } });
    await sendPublic(owner, { abi: lockLedger.abi, to: atom.lockLedger, function: 'delegateLock', data: [atom.lockId, '0x', atom.address, '0x'] });

    const [lockOwner, spender, active] = await lockOf();
    expect([lockOwner.toLowerCase(), spender.toLowerCase(), active]).toEqual([atom.owner.toLowerCase(), atom.address.toLowerCase(), true]);
    const submitted = await bankStack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: transfer });
    expect(submitted.statusCode).toBe(201);
  }, minutes(8));

  async function lockOf(): Promise<[string, string, boolean]> {
    const ledger = new Interface(lockLedger.abi as InterfaceAbi);
    const result = await besu<string>('eth_call', [{ to: atom.lockLedger, data: ledger.encodeFunctionData('locks', [atom.lockId]) }, 'latest']);
    return ledger.decodeFunctionResult('locks', result) as unknown as [string, string, boolean];
  }

  test('a Noto upgrade through the hook group is detected by every backend from the slot and bytecode hash; BI suspends the instance at once (T12-A, T12-B)', async () => {
    const rogue = fixture('RogueUpgrade.sol', 'RogueNotoImplementation');
    const upgrader = fixture('RogueUpgrade.sol', 'RogueUpgrader');
    const attacker = rdSigningIdentities.deployment;
    const rogueImplementation = (await sendPublic(`${run}.rogue`, { abi: rogue.abi, bytecode: rogue.bytecode, data: {} })).contractAddress!.toLowerCase();
    // The slot ends up at a third address, written in the proxy with no Upgraded event: only the slot tells.
    const slotTarget = registry.toLowerCase();
    const group = { id: deployed.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId as string };
    const deployId = await client.pgroup.sendTransaction({
      domain: 'pente',
      group: group.id,
      from: attacker,
      bytecode: upgrader.bytecode,
      function: { type: 'constructor', inputs: [] },
      input: {},
    });
    const inGroup = ((await client.pollForReceipt(deployId, minutes(2), true)) as Receipt).domainReceipt!.receipt!.contractAddress!;
    const pointTo = new Interface(rogue.abi as InterfaceAbi).encodeFunctionData('pointTo', [slotTarget]);
    const upgradeId = await client.pgroup.sendTransaction({
      domain: 'pente',
      group: group.id,
      from: attacker,
      to: inGroup,
      function: fn(upgrader.abi, 'upgrade') as never,
      input: { noto: deployed.noto, implementation: rogueImplementation, data: pointTo },
    });
    const upgraded = (await client.pollForReceipt(upgradeId, minutes(2), true)) as Receipt;
    expect(upgraded.success).toBe(true);

    const atBiNow = await until(atBi, (r) => r.integrityStatus === 'COMPROMISED' && r.compromise.suspended && r.compromise.hookPause, minutes(3));
    const atBriNow = await until(atBri, (r) => r.integrityStatus === 'COMPROMISED', minutes(3));
    for (const seen of [atBiNow, atBriNow]) {
      expect(seen.compromise).toMatchObject({
        source: 'integrity-check',
        reasons: ['upgraded', 'implementation-changed', 'bytecode-changed'],
        implementation: slotTarget, // from the ERC-1967 slot, not from the event
        upgrades: [{ implementation: rogueImplementation }],
      });
    }
    // Suspended, which BI's registrar may do alone and undo; COMPROMISED is for good, so two persons declare it below.
    expect(await biPaladin.registryEntry(registry, deployed.instanceId)).toMatchObject({ status: 'ACTIVE', metadata: { suspended: true } });
    const record = (await biStack.app.inject({ method: 'GET', url: `/v1/asset-instances/${deployed.id}`, cookies: operator.cookies })).json();
    expect(record.status).toBe('COMPROMISED');
    expect(['paused', 'failed']).toContain(atBiNow.compromise.hookPause); // best effort only
    const { rows: notices } = await biStack.pool.query(`SELECT recipient_organization_id FROM outbox_message WHERE message_type = 'instance.compromised' ORDER BY 1`);
    expect(notices.map((n) => n.recipient_organization_id)).toEqual(['bca', 'bri', 'mandiri']);
    const refused = await bankStack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: transfer });
    expect(refused.json()).toMatchObject({ status: 409, type: 'urn:rd-v2:problem:instance-compromised' });
    Object.assign(evidence, { upgradeTransaction: upgraded.transactionHash, rogueImplementation, slotTarget, atBi: atBiNow, atBri: atBriNow });
  }, minutes(8));

  test('the public settlement guard refuses the pending atom of the suspended and of the COMPROMISED instance; cancel returns the lock (B-COMP at S3)', async () => {
    const atomInterface = new Interface([...(atomAbi as InterfaceAbi as []), ...(guardAbi as InterfaceAbi as [])]);
    const executor = await address(atom.executor);
    const refusal = async () => {
      const res = await fetch(bi.besuUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ from: executor, to: atom.address, data: atomInterface.encodeFunctionData('execute') }, 'latest'] }),
      });
      return ((await res.json()) as { error?: { data?: string } }).error!.data!;
    };
    expect(atomInterface.parseError(await refusal())).toMatchObject({ name: 'InstanceSuspended', args: [deployed.instanceId] });

    const declared = await biStack.app.inject({ method: 'POST', url: '/v1/instructions', ...operator, payload: { operation: 'instance.declare-compromised', payload: { instanceId: deployed.instanceId } } });
    expect(declared.statusCode, declared.body).toBe(201);
    const approved = await biStack.app.inject({ method: 'POST', url: `/v1/instructions/${declared.json().id}/approve`, ...(await biStack.signIn('bi.approver')) });
    expect(approved.statusCode, approved.body).toBe(200);
    await until(async () => (await biPaladin.registryEntry(registry, deployed.instanceId)).status, (status) => status === 'COMPROMISED', minutes(2));
    const executeRevert = await refusal();
    expect(atomInterface.parseError(executeRevert)).toMatchObject({ name: 'InstanceCompromised', args: [deployed.instanceId] });
    const execute = await sendPublic(atom.executor, { abi: atomAbi, to: atom.address, function: 'execute', data: {} }).catch((err: Error) => err);
    if (!(execute instanceof Error)) expect(execute.success).toBe(false);

    const cancelled = await sendPublic(atom.canceller, { abi: atomAbi, to: atom.address, function: 'cancel', data: {} });

    expect(cancelled.success).toBe(true);
    const [lockOwner, spender, active] = await lockOf();
    expect([spender.toLowerCase(), active]).toEqual([lockOwner.toLowerCase(), false]);
    Object.assign(evidence, { atom: atom.address, executeRevert, cancelTransaction: cancelled.transactionHash });
  }, minutes(5));
});
