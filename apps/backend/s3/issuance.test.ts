// S3 (spec §11.2): RD Issuance end to end between BI and Bank BRI on the devnet (#79, spec §5.2, AC-03.2 at S3), and its
// failure handling (#80: T14-A, T14-B, AC-03.3 at S3). Both backends talk to their own real Paladin node and to each other
// over mTLS; BI reaches the real Mock RTGS service. RD is deployed by BI's saga first, against an AssetRegistry of this
// run's own.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { hexlify, id as keccakText, ZeroHash } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { paladinAdapter, rdKinds, type HookGroup, type PaladinAdapter } from '../src/paladin.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { clock, credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, deployContracts, nodeOf, paladinOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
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

describe('RD Issuance between BI and Bank BRI on the devnet', () => {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  let rtgs: Awaited<ReturnType<typeof startMockRtgs>>;
  let mockRtgs: MockRtgsAdapter;
  let biStack: Awaited<ReturnType<typeof startPeerStack>>;
  let briStack: Awaited<ReturnType<typeof startPeerStack>>;
  let biOperator: Session;
  let briOperator: Session;
  let briApprover: Session;
  let biApprover: Session;
  let noto: string;
  let hook: string;
  let group: HookGroup;
  const biPaladin: PaladinAdapter = paladinAdapter(bi.paladinUrl);
  /** While set, BI's saga cannot submit a mint: each try times out before it reaches the node. */
  const held = { mint: false };

  beforeAll(async () => {
    const biPaladin = paladinAdapter(bi.paladinUrl);
    const contracts = await deployContracts('issuance');
    rtgs = await startMockRtgs();
    await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
    mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
    const polling = { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000 };
    [biStack, briStack] = await Promise.all([
      startPeerStack(
        'bi',
        biCreds,
        {
          paladin: { ...biPaladin, mintNoto: (...args) => (held.mint ? Promise.reject(new Error('no receipt within 120s (held by the test)')) : biPaladin.mintNoto(...args)) },
          besu: besuAdapter(bi.besuUrl),
          ipfs: ipfsAdapter(bi.ipfsUrl),
          mockRtgs,
        },
        { ...polling, notoBaseline: await approvedNotoBaseline() },
      ),
      startPeerStack('bank', briCreds, { paladin: paladinAdapter(bri.paladinUrl) }, polling),
    ]);
    await biStack.reloadPeers([peerEntry(briCreds, briStack.url)]);
    await briStack.reloadPeers([peerEntry(biCreds, biStack.url)]);
    [biOperator, briOperator, briApprover] = await Promise.all([
      biStack.stack.signIn('bi.operator'),
      briStack.stack.signIn('bank.operator'),
      briStack.stack.signIn('bank.approver'),
    ]);

    biApprover = await biStack.stack.signIn('bi.approver');
    const { id } = (await biStack.stack.app.inject({ method: 'POST', url: '/v1/asset-instances', ...biOperator, payload: { terms: rdTerms } })).json();
    await biStack.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...biOperator });
    await biStack.stack.app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...biApprover });
    const instance = await until(
      async () => (await biStack.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: biOperator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    noto = instance.noto;
    hook = instance.hook;
    const { rows } = await biStack.stack.pool.query<{ id: string }>(
      `SELECT verification->>'groupId' AS id FROM deployment_step WHERE asset_instance_id = $1 AND step = 'create-hook-group'`,
      [id],
    );
    group = { id: rows[0]!.id, address: instance.group };
    // RD is minted only to an eligible Wallet (spec §4.2).
    const eligibility = { change: 'eligibility', organizationId: 'bri', wallet: 'bri.rd.settlement', eligible: true };
    expect(await approvedRdPolicyChange(biStack.stack.app, await biStack.stack.signIn('bi.policy-admin'), biApprover, eligibility, minutes(2))).not.toBeNull();
    await until(
      async () => (await briStack.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: briOperator.cookies })).json().items,
      (items: { status: string }[]) => items?.some((i) => i.status === 'ACTIVE'),
      minutes(2),
    );
  }, minutes(15));
  afterAll(async () => {
    await Promise.all([biStack?.stop(), briStack?.stop()]);
    await rtgs?.stop();
  });

  test('a Bank Operator requests, a Bank Approver approves; BI funds, mints through the hook and the notary, and Bank BRI sees its balance on its own node (AC-03.2 at S3)', async () => {
    const amount = '1000000000'; // Rp100,000
    const made = await briStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount } } });
    const requestId = made.json().id as string;
    expect((await briStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${requestId}/approve`, ...briApprover })).statusCode).toBe(200);
    expect((await briStack.deliver()).delivered).toHaveLength(1);
    expect(await biStack.process()).toBe(1);

    const atBi = async () =>
      (await biStack.stack.app.inject({ method: 'GET', url: '/v1/conversions', cookies: biOperator.cookies })).json().items.find((c: { requestId: string }) => c.requestId === requestId);
    const issued = await until(atBi, (c) => c?.status === 'ISSUED' || c?.status === 'REJECTED', minutes(5));
    expect(issued).toMatchObject({ status: 'ISSUED', wallet: 'bri.rd.settlement', amount, failure: null });
    expect(issued.history.map((h: { status: string }) => h.status)).toEqual(['ISSUANCE_REQUESTED', 'FUNDING_PENDING', 'FUNDED', 'MINT_PENDING', 'ISSUED']);
    expect(await mockRtgs.find('debit', issued.conversionReference)).toMatchObject({ account: 'giro.bri', amount });

    // The minted state reaches Bank BRI's node after the receipt; the balance is read from it, not from any message.
    const balance = await until(
      async () => (await briStack.stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: briOperator.cookies })).json(),
      (b) => b.balance === amount,
      minutes(2),
    );
    expect(balance).toEqual({ wallet: 'bri.rd.settlement', balance: amount });

    await until(async () => (await biStack.deliver()).delivered.length, (n) => n === 1, minutes(1));
    await briStack.process();
    const atBri = (await briStack.stack.app.inject({ method: 'GET', url: '/v1/conversions', cookies: briOperator.cookies })).json().items[0];
    expect(atBri).toMatchObject({ requestId, status: 'ISSUED', conversionReference: issued.conversionReference, ledger: issued.ledger });

    // The mint landed on Besu in the block BI took as final.
    const height = await paladinOf('bi').bidx.getConfirmedBlockHeight();
    expect(Number(height)).toBeGreaterThanOrEqual(issued.ledger.blockNumber);
    saveEvidence('79-rd-issuance', { runId: run, noto, requestId, conversionReference: issued.conversionReference, ledger: issued.ledger, history: issued.history });
  }, minutes(10));

  test('the hook refuses a second mint against the used Conversion Reference, even from bi.rd.minter', async () => {
    const issued = (await biStack.stack.app.inject({ method: 'GET', url: '/v1/conversions', cookies: biOperator.cookies })).json().items[0];
    const replay = paladinAdapter(bi.paladinUrl).mintNoto(`${run}/replay`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', issued.amount, issued.commitment);

    await expect(replay).rejects.toThrow(new RegExp(`InvalidReference|${keccakText('InvalidReference()').slice(2, 10)}`));
  }, minutes(5));

  const invalidReference = new RegExp(`InvalidReference|${keccakText('InvalidReference()').slice(2, 10)}`);
  const atBi = async (requestId: string) =>
    (await biStack.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=100', cookies: biOperator.cookies })).json().items.find((c: { requestId: string }) => c.requestId === requestId);
  /** A BI Operator asks for a compensation step and a BI Approver approves it. */
  const compensate = async (operation: 'rd.issuance.void' | 'rd.issuance.reversal', conversionId: string) => {
    const asked = await biStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...biOperator, payload: { operation, payload: { conversionId } } });
    expect(asked.statusCode).toBe(201);
    expect((await biStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${asked.json().id}/approve`, ...biApprover })).statusCode).toBe(200);
  };
  const giro = async () => BigInt((await mockRtgs.accounts()).find((a) => a.id === 'giro.bri')!.balance);

  test('void-before-compensate: the void lands in the hook, the held mint then fails on Besu, and only then is the debit reversed (T14-B, AC-03.3 at S3)', async () => {
    const amount = '2000000000';
    held.mint = true;
    const made = await briStack.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount } } });
    const requestId = made.json().id as string;
    await briStack.stack.app.inject({ method: 'POST', url: `/v1/instructions/${requestId}/approve`, ...briApprover });
    await briStack.deliver();
    await biStack.process();

    const stuck = await until(() => atBi(requestId), (c) => c?.attempt?.status === 'UNKNOWN', minutes(5));
    expect(stuck.status).toBe('MINT_PENDING');
    clock.offsetMs = minutes(16); // past the conversion settlement time limit
    try {
      await until(() => atBi(requestId), (c) => c.overdueAt !== null, minutes(1));
    } finally {
      clock.offsetMs = 0;
    }
    const giroBefore = await giro();

    await compensate('rd.issuance.void', stuck.id);
    const voided = await until(() => atBi(requestId), (c) => c.status === 'VOIDED' || c.status === 'ISSUED', minutes(5));
    expect(voided).toMatchObject({ status: 'VOIDED', attempt: { status: 'CANCELLED' } });
    expect(await biPaladin.conversionReferenceStatus(group, hook, stuck.commitment)).toBe('VOIDED');
    expect(await mockRtgs.find('reversal', stuck.conversionReference)).toBeNull();

    // The mint, sent now under the saga's own key and by bi.rd.minter, fails on the ledger: the void decided it.
    held.mint = false;
    const mintKey = stuck.attempt.idempotencyKeys.mint as string;
    await expect(biPaladin.mintNoto(mintKey, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', amount, stuck.commitment)).rejects.toThrow(invalidReference);
    expect(await biPaladin.transaction(mintKey)).toMatchObject({ status: 'failed' });
    expect(await mockRtgs.find('reversal', stuck.conversionReference)).toBeNull();

    await compensate('rd.issuance.reversal', stuck.id);
    const compensated = await until(() => atBi(requestId), (c) => c.status === 'COMPENSATED', minutes(2));
    expect(await mockRtgs.find('reversal', stuck.conversionReference)).toMatchObject({ account: 'giro.bri', amount });
    expect(await giro()).toBe(giroBefore + BigInt(amount));
    saveEvidence('80-t14-b-void-before-compensate', { runId: run, requestId, conversionReference: stuck.conversionReference, history: compensated.history, attempt: compensated.attempt });
  }, minutes(15));

  test('a mint and a void racing on one Conversion Reference: exactly one lands, and the hook records which (T14-A at S3)', async () => {
    const amount = '100000000';
    const commitment = hexlify(randomBytes(32));
    const wallet = await biPaladin.resolveSigningIdentity('bri.rd.settlement@bri');
    await biPaladin.sendToHook(`${run}/race/register`, group, hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
      commitment,
      rdKinds.ISSUANCE,
      wallet,
      amount,
      hexlify(randomBytes(32)),
      ZeroHash, // of no event
    ]);

    const [mint, voided] = await Promise.allSettled([
      biPaladin.mintNoto(`${run}/race/mint`, noto, rdSigningIdentities.minter, 'bri.rd.settlement@bri', amount, commitment),
      biPaladin.sendToHook(`${run}/race/void`, group, hook, rdSigningIdentities.conversionRegistrar, 'voidConversionReference', [commitment]),
    ]);

    expect([mint, voided].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const status = await biPaladin.conversionReferenceStatus(group, hook, commitment);
    expect(status).toBe(mint.status === 'fulfilled' ? 'USED' : 'VOIDED');
    expect(await biPaladin.transaction(mint.status === 'fulfilled' ? `${run}/race/void` : `${run}/race/mint`)).toMatchObject({ status: 'failed' });
    saveEvidence('80-t14-a-race', { runId: run, winner: mint.status === 'fulfilled' ? 'mint' : 'void', status });
  }, minutes(10));
});
