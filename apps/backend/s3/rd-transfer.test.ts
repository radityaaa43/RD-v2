// S3 (spec §11.2): RD transfer between banks on the devnet (#82, spec §5.3, FR-04, AC-04.1, T5). BI's saga deploys RD on
// BI's node; Bank BRI pays Bank Mandiri from its own backend and node; Bank Mandiri records the incoming RD from canonical
// state on its own node; Bank BCA, not a party, holds none of it. The RD hook runs on BI's notary. BI's Supervisor sees the
// transfer as notary (#107).
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { OrganizationConfig } from '../src/config.ts';
import { rdSigningIdentities } from '../src/deployments.ts';
import { besuAdapter } from '../src/besu.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from '../test/peer-stack.ts';
import { startStack, type Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployLeaseGuard, leaseForTheRun, deployAssetRegistry, nodeOf, runId as run, saveEvidence } from './devnet.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';

const minutes = (n: number) => n * 60_000;
const RP_100K = 1_000_000_000n; // Rp100,000 at ledger scale 4
/** A revert of the hook, by name or by its selector, as the node reports it. */
const reverted = (error: string) => new RegExp(`${error}|${keccakText(`${error}()`).slice(2, 10)}`);
const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
const bank = (id: string, name: string, rdTransferLimits?: OrganizationConfig['rdTransferLimits']): OrganizationConfig => ({
  id,
  name,
  role: 'bank',
  wallets: [
    { id: `${id}.rd.settlement`, function: 'rd.settlement', signingIdentity: `${id}.rd.settlement` },
    { id: `${id}.dfabi.holding`, function: 'dfabi.holding', signingIdentity: `${id}.dfabi.holding` },
  ],
  rdTransferLimits,
});

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(5)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

type Stack = Awaited<ReturnType<typeof startStack>>;
interface Transfer {
  id: string;
  direction: string;
  amount: string;
  status: string;
  failure: string | null;
  ledger: { transactionHash: string; blockNumber: number } | null;
}

describe('RD transfer on the devnet: Bank BRI pays Bank Mandiri, Bank BCA is not a party', () => {
  const nodes = { bi: paladinAdapter(nodeOf('bi').paladinUrl), bri: paladinAdapter(nodeOf('bri').paladinUrl), mandiri: paladinAdapter(nodeOf('mandiri').paladinUrl), bca: paladinAdapter(nodeOf('bca').paladinUrl) };
  let bi: Stack;
  let bri: Stack;
  let mandiri: Stack;
  let bca: Stack;
  let noto: string;
  const sessions: Record<string, Session> = {};
  const evidence: Record<string, unknown> = { ticket: 82, runId: run };

  const transfersOf = async (stack: Stack, org: string) =>
    (await stack.app.inject({ method: 'GET', url: '/v1/rd/transfers?limit=100', cookies: sessions[org]!.cookies })).json().items as Transfer[];
  const balanceOf = async (stack: Stack, org: string) => (await stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: sessions[org]!.cookies })).json().balance as string;
  const pay = async (recipient: string, amount: bigint) => {
    const made = await bri.app.inject({ method: 'POST', url: '/v1/instructions', ...sessions.briOperator!, payload: { operation: 'rd.transfer', payload: { recipient, amount: String(amount) } } });
    expect(made.statusCode).toBe(201);
    expect((await bri.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...sessions.briApprover! })).statusCode).toBe(200);
    return made.json().id as string;
  };
  const outcome = (id: string) => until(async () => (await transfersOf(bri, 'bri')).find((t) => t.id === id)!, (t) => t.status === 'SETTLED' || t.status === 'FAILED');

  beforeAll(async () => {
    const registry = await deployAssetRegistry('bi', `${run}/rd-transfer/asset-registry`, rdSigningIdentities.registrar);
    const polling = { assetRegistryAddress: registry, registryPollMs: 2000, ledgerPollMs: 2000 };
    bi = await startStack(
      'bi',
      // BI's peer directory: the banks of the approved Organization configuration.
      { paladin: nodes.bi, besu: besuAdapter(nodeOf('bi').besuUrl), ipfs: ipfsAdapter(nodeOf('bi').ipfsUrl), peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))) },
      { ...polling, notoBaseline: await approvedNotoBaseline(), leaseGuardAddress: await deployLeaseGuard(`${run}/rd-transfer/lease-guard`, leaseForTheRun) },
    );
    [bri, mandiri, bca] = await Promise.all([
      startStack('bank', { paladin: nodes.bri }, { ...polling, organization: bank('bri', 'Bank BRI', { counterparties: { mandiri: '0', bca: '0' } }) }),
      startStack('bank', { paladin: nodes.mandiri }, { ...polling, organization: bank('mandiri', 'Bank Mandiri') }),
      startStack('bank', { paladin: nodes.bca }, { ...polling, organization: bank('bca', 'Bank BCA') }),
    ]);
    const [operator, approver, admin] = await Promise.all([bi.signIn('bi.operator'), bi.signIn('bi.approver'), bi.signIn('bi.policy-admin')]);
    [sessions.briOperator, sessions.briApprover, sessions.bri, sessions.mandiri, sessions.bca] = await Promise.all([
      bri.signIn('bank.operator'),
      bri.signIn('bank.approver'),
      bri.signIn('bank.viewer'),
      mandiri.signIn('bank.viewer'),
      bca.signIn('bank.viewer'),
    ]);

    const { id } = (await bi.app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
    await bi.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
    await bi.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
    const instance = await until(
      async () => (await bi.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    noto = instance.noto;
    const group = { id: instance.steps.find((s: { step: string }) => s.step === 'create-hook-group').verification.groupId, address: instance.group };

    // Bank BRI and Bank Mandiri are eligible; Bank BCA is not.
    for (const org of ['bri', 'mandiri']) {
      expect(await approvedRdPolicyChange(bi.app, admin, approver, { change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true }, minutes(2))).not.toBeNull();
    }
    // RD for Bank BRI: a funded Conversion Reference and its mint, as the issuance saga sends them.
    const key = keccakText(`${run}/rd-transfer/issuance`);
    await nodes.bi.sendToHook(`${run}/rd-transfer/register`, group, instance.hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      key,
      0,
      await nodes.bi.resolveSigningIdentity('bri.rd.settlement@bri'),
      String(10n * RP_100K),
      keccakText(`${run}/rd-transfer/rtgs`),
    ]);
    await nodes.bi.mintNoto(`${run}/rd-transfer/mint`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', String(10n * RP_100K), key);
    await until(() => balanceOf(bri, 'bri'), (b) => b === String(10n * RP_100K));
  }, minutes(20));

  afterAll(async () => {
    saveEvidence('82-rd-transfer', evidence);
    await Promise.all([bi?.stop(), bri?.stop(), mandiri?.stop(), bca?.stop()]);
  }, minutes(1));

  test('the RD hook refuses a transfer to an ineligible Wallet: the Noto transfer reverts and nothing moves (AC-04.1, T5)', async () => {
    const failed = await outcome(await pay('bca', RP_100K));
    expect(failed).toMatchObject({ status: 'FAILED', ledger: null });
    expect(failed.failure).toMatch(reverted('NotEligible'));
    // A whole-sen check the backend's schema keeps from the API, straight on the node: refused by the hook.
    await expect(nodes.bri.transferNoto(`${run}/rd-transfer/not-whole-sen`, noto, 'bri.rd.settlement', 'mandiri.rd.settlement@mandiri', '150', keccakText('salted'))).rejects.toThrow(
      reverted('NotWholeSen'),
    );
    expect(await nodes.bri.notoBalance(noto, 'bri.rd.settlement')).toBe(String(10n * RP_100K));
    expect(await balanceOf(bca, 'bca')).toBe('0');
    evidence.refused = failed;
  }, minutes(10));

  test('Bank BRI pays Bank Mandiri; Bank Mandiri sees the incoming RD after finality on its own node; Bank BCA holds none of it', async () => {
    const settled = await outcome(await pay('mandiri', 3n * RP_100K));
    expect(settled).toMatchObject({ status: 'SETTLED', failure: null, ledger: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    expect(await balanceOf(bri, 'bri')).toBe(String(7n * RP_100K));

    const incoming = await until(() => transfersOf(mandiri, 'mandiri'), (items) => items.length > 0);
    expect(incoming).toEqual([expect.objectContaining({ direction: 'INCOMING', amount: String(3n * RP_100K), status: 'SETTLED', ledger: settled.ledger })]);
    expect(await balanceOf(mandiri, 'mandiri')).toBe(String(3n * RP_100K));

    // The transfer's states: Bank Mandiri holds its own output; Bank BCA, not a party, holds none and records nothing.
    const event = (await nodes.bri.notoTransfers(noto, settled.ledger!.blockNumber)).find((e) => e.transactionHash === settled.ledger!.transactionHash)!;
    const states = [...event.inputs, ...event.outputs];
    expect(await nodes.mandiri.notoStates(noto, states)).toContainEqual(expect.objectContaining({ amount: String(3n * RP_100K), confirmed: true }));
    expect(await nodes.bca.notoStates(noto, states)).toEqual([]);
    expect(await transfersOf(bca, 'bca')).toEqual([]);
    evidence.settled = settled;
    evidence.incoming = incoming;
  }, minutes(10));

  test("BI's Supervisor sees the transfer's parties and amount as notary and is audited; a BI Operator and Bank BCA see none of it (#107, AC-15.1)", async () => {
    const settled = (await transfersOf(bri, 'bri')).find((t) => t.status === 'SETTLED')!;
    const [supervisor, operator] = await Promise.all([bi.signIn('bi.supervisor'), bi.signIn('bi.operator')]);
    const read = (stack: Stack, cookies: Session['cookies']) => stack.app.inject({ method: 'GET', url: '/v1/supervision/ledger', cookies });

    const view = await until(
      async () => (await read(bi, supervisor.cookies)).json(),
      (v) => v.movements?.some((m: { transactionHash: string }) => m.transactionHash === settled.ledger!.transactionHash),
    );
    const party = (org: string, more = {}) => expect.objectContaining({ organizationId: org, wallet: `${org}.rd.settlement`, ...more });
    expect(view.movements).toContainEqual(
      expect.objectContaining({ seriesCode: 'RD', transactionHash: settled.ledger!.transactionHash, kind: 'transfer', from: party('bri'), to: party('mandiri'), amount: String(3n * RP_100K) }),
    );
    expect(view.instances.find((i: { seriesCode: string }) => i.seriesCode === 'RD').holdings).toEqual(
      expect.arrayContaining([party('bri', { amount: String(7n * RP_100K) }), party('mandiri', { amount: String(3n * RP_100K) })]),
    );
    const audited = await bi.pool.query("SELECT 1 FROM audit_event WHERE action = 'supervisor-read' AND actor_id = $1 AND target = 'GET /v1/supervision/ledger'", [supervisor.user.id]);
    expect(audited.rowCount).toBeGreaterThan(0);

    // A BI Operator sees only BI's own business; Bank BCA's backend serves no such view and its node holds none of the states.
    expect((await read(bi, operator.cookies)).statusCode).toBe(403);
    expect((await read(bca, sessions.bca!.cookies)).statusCode).toBe(404);
    expect(await nodes.bca.notoSupply(noto)).toEqual({ total: '0', balances: {} });
    evidence.supervision = view;
  }, minutes(5));
});
