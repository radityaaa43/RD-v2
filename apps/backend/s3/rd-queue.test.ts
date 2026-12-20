// S3 (spec §11.2): the RD payment queue on the devnet (ADR-0025). Bank BRI's transfers to Bank Mandiri wait in the RD hook on
// BI's notary, signed by Bank BRI's own node; BI's backend pays them when their turn comes. The obligation module is replaced
// while one waits. What Bank Mandiri agreed to receive by a lock stops counting once it withdraws.
import { id as keccakText } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import type { OrganizationConfig } from '../src/config.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { purposeBytes, rdDigests, transferKind } from '../src/rd-terms.ts';
import { credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';
import type { Session } from '../test/stack.ts';
import { acceptedBy, approvedNotoBaseline, deployContracts, leaseForTheRun, mintRd, nodeOf, onLedger, runId as run, saveEvidence } from './devnet.ts';

const minutes = (n: number) => n * 60_000;
const RP_100K = 1_000_000_000n; // Rp100,000 at ledger scale 4
const reverted = (error: string, ...types: string[]) => new RegExp(`${error}|${keccakText(`${error}(${types.join()})`).slice(2, 10)}`);
const briBank: OrganizationConfig = {
  id: 'bri',
  name: 'Bank BRI',
  role: 'bank',
  wallets: [
    { id: 'bri.rd.settlement', function: 'rd.settlement', signingIdentity: 'bri.rd.settlement' },
    { id: 'bri.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'bri.dfabi.holding' },
  ],
  rdTransferLimits: { counterparties: { mandiri: '0' } },
};

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(3)): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

interface Transfer {
  id: string;
  status: string;
  failure: string | null;
  priority: number;
  changePending: boolean;
  ledger: { transactionHash: string; blockNumber: number } | null;
}

describe('the RD payment queue on the devnet', () => {
  const nodes = { bi: paladinAdapter(nodeOf('bi').paladinUrl), bri: paladinAdapter(nodeOf('bri').paladinUrl), mandiri: paladinAdapter(nodeOf('mandiri').paladinUrl) };
  type Peer = Awaited<ReturnType<typeof startPeerStack>>;
  let bi: Peer;
  let bri: Peer;
  let rd: ReturnType<typeof onLedger>;
  let admin: Session;
  let approver: Session;
  let briOperator: Session;
  let briApprover: Session;
  const evidence: Record<string, unknown> = { runId: run };

  const post = (peer: Peer, url: string, session: Session, payload?: object) => peer.stack.app.inject({ method: 'POST', url, ...session, payload });
  const instruct = async (peer: Peer, maker: Session, checker: Session, operation: string, payload: object) => {
    const made = await post(peer, '/v1/instructions', maker, { operation, payload });
    expect(made.statusCode, made.body).toBe(201);
    const approved = await post(peer, `/v1/instructions/${made.json().id}/approve`, checker);
    expect(approved.statusCode, approved.body).toBe(200);
    return made.json().id as string;
  };
  const exchange = async () => {
    for (const p of [bi, bri]) await p.deliver();
    for (const p of [bi, bri]) await p.process();
  };
  const pay = (amount: bigint, more: object = {}) => instruct(bri, briOperator, briApprover, 'rd.transfer', { recipient: 'mandiri', amount: String(amount), ...more });
  const reach = (id: string, done: (t: Transfer) => boolean) =>
    until(
      async () => {
        await exchange();
        return ((await bri.stack.app.inject({ method: 'GET', url: '/v1/rd/transfers?limit=100', cookies: briOperator.cookies })).json().items as Transfer[]).find((t) => t.id === id)!;
      },
      (t) => !!t && done(t),
    );
  const waiting = (id: string, why: RegExp) =>
    until(
      async () => {
        await exchange();
        return (await bi.stack.pool.query('SELECT status, reason FROM rd_debit WHERE transfer_id = $1', [id])).rows[0] as { status: string; reason: string | null } | undefined;
      },
      (d) => d?.status === 'WAITING' && why.test(d.reason ?? ''),
    );
  const held = async () => ({ bri: BigInt(await nodes.bri.notoBalance(rd.noto, 'bri.rd.settlement')), mandiri: BigInt(await nodes.mandiri.notoBalance(rd.noto, 'mandiri.rd.settlement')) });

  beforeAll(async () => {
    const contracts = await deployContracts('rd-queue', leaseForTheRun);
    const [biCreds, briCreds] = [credentials('bi'), credentials('bri')];
    const polling = { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000 };
    [bi, bri] = await Promise.all([
      startPeerStack(
        'bi',
        biCreds,
        { paladin: nodes.bi, besu: besuAdapter(nodeOf('bi').besuUrl), ipfs: ipfsAdapter(nodeOf('bi').ipfsUrl) },
        { ...polling, notoBaseline: await approvedNotoBaseline(), moduleNoticeMs: 20_000 },
      ),
      startPeerStack('bank', briCreds, { paladin: nodes.bri, besu: besuAdapter(nodeOf('bri').besuUrl) }, { ...polling, organization: briBank }),
    ]);
    await bi.reloadPeers([peerEntry(briCreds, bri.url), ...['mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))]);
    await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
    const operator = await bi.stack.signIn('bi.operator');
    [approver, admin, briOperator, briApprover] = await Promise.all([bi.stack.signIn('bi.approver'), bi.stack.signIn('bi.policy-admin'), bri.stack.signIn('bank.operator'), bri.stack.signIn('bank.approver')]);

    const terms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };
    const { id } = (await post(bi, '/v1/asset-instances', operator, { terms })).json();
    await post(bi, `/v1/asset-instances/${id}/submit`, operator);
    await post(bi, `/v1/asset-instances/${id}/approve`, approver);
    const instance = await until(
      async () => (await bi.stack.app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
      (i) => i.status === 'ACTIVE' || i.failure !== null,
      minutes(10),
    );
    expect(instance).toMatchObject({ status: 'ACTIVE' });
    rd = onLedger(instance);
    for (const org of ['bri', 'mandiri']) {
      expect(await approvedRdPolicyChange(bi.stack.app, admin, approver, { change: 'eligibility', organizationId: org, wallet: `${org}.rd.settlement`, eligible: true }, minutes(2))).not.toBeNull();
    }
    await mintRd(nodes.bi, `${run}/rd-queue/first`, rd, 'bri', 2n * RP_100K);
    await until(held, (b) => b.bri === 2n * RP_100K);
  }, minutes(20));

  afterAll(async () => {
    saveEvidence('rd-queue', evidence);
    await Promise.all([bi?.stop(), bri?.stop()]);
  }, minutes(1));

  test('a transfer the bank cannot pay waits, holds up the one behind it, also on the node itself, and is paid once there is RD', async () => {
    const big = await pay(5n * RP_100K);
    await waiting(big, /^Not enough RD$/);
    const small = await pay(RP_100K);
    await waiting(small, /^Behind another transfer/);
    const around = await nodes.bri.transferNoto(`${run}/rd-queue/around`, rd.noto, 'bri.rd.settlement', 'mandiri.rd.settlement@mandiri', String(RP_100K), '0x').then(() => null, (err: Error) => err.message);
    expect(around).toMatch(reverted('NotNext'));

    // Moved ahead by two persons and the bank's signature, the small one is paid from what there is.
    await instruct(bri, briOperator, briApprover, 'rd.transfer.reorder', { transferId: small, urgent: false, priority: 1 });
    const paidFirst = await reach(small, (t) => t.status === 'SETTLED');
    expect(paidFirst).toMatchObject({ priority: 1, changePending: false, ledger: { transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    expect(await held()).toEqual({ bri: RP_100K, mandiri: RP_100K });

    await mintRd(nodes.bi, `${run}/rd-queue/second`, rd, 'bri', 4n * RP_100K);
    const paid = await reach(big, (t) => t.status === 'SETTLED');
    await until(held, (b) => b.bri === 0n && b.mandiri === 6n * RP_100K);
    Object.assign(evidence, { around, paidFirst, paid });
  }, minutes(12));

  test('a transfer the node refuses waits when the bank would keep too little, and fails without a word on the payee when that one may not receive it', async () => {
    const limits = async (maximumBalance: bigint, minimumBalance: bigint) =>
      expect(
        await approvedRdPolicyChange(
          bi.stack.app, admin, approver,
          { change: 'limits', limits: { totalCirculation: '0', perIssuance: '0', perRedemption: '0', perTransfer: '0', maximumBalance: String(maximumBalance), minimumBalance: String(minimumBalance) } },
          minutes(2),
        ),
      ).not.toBeNull();
    await mintRd(nodes.bi, `${run}/rd-queue/minimum`, rd, 'bri', 2n * RP_100K);
    await until(held, (b) => b.bri === 2n * RP_100K);
    await limits(0n, RP_100K);
    const ends = (t: Transfer) => !['PENDING', 'UNKNOWN', 'QUEUED'].includes(t.status);
    const rejected = await reach(await pay(2n * RP_100K, { settleOrReject: true }), ends);
    expect(rejected).toMatchObject({ status: 'REJECTED', failure: 'Not enough RD' });
    const id = await pay(2n * RP_100K);
    await waiting(id, /^Not enough RD$/);
    await instruct(bri, briOperator, briApprover, 'rd.transfer.cancel', { transferId: id, reason: 'Paid in another way' });
    await reach(id, (t) => t.status === 'CANCELLED');

    await limits((await held()).mandiri, 0n);
    const refused = await reach(await pay(2n * RP_100K), ends);
    expect(refused).toMatchObject({ status: 'FAILED', failure: 'Its payee cannot receive RD now' });
    await limits(0n, 0n);
    await reach(await pay(2n * RP_100K), (t) => t.status === 'SETTLED');
    evidence.refusedByTheNode = { rejected, refused };
  }, minutes(12));

  test('the obligation module is replaced while a transfer waits, which is then cancelled by its bank', async () => {
    const id = await pay(3n * RP_100K);
    await waiting(id, /Not enough RD/);
    const before = await nodes.bi.installedModule(rd.group, rd.hook, 'RdObligation');
    await bi.stack.pool.query(`UPDATE deployment_step SET verification = verification || $1 WHERE step = 'deploy-obligation-module'`, [{ moduleVersion: 'RdObligation@earlier' }]);
    const replacement = async () => (await bi.stack.app.inject({ method: 'GET', url: '/v1/rd/modules', cookies: admin.cookies })).json().replacements[0] as { id: string; status: string; address: string; failure: string | null };
    expect((await post(bi, '/v1/rd/modules/replacements', admin, { module: 'RdObligation' })).statusCode).toBe(201);
    const ready = await until(replacement, (r) => r.status === 'READY');
    await instruct(bi, admin, approver, 'rd.module.replace', { replacementId: ready.id, activateAt: new Date(Date.now() + 45_000).toISOString(), reason: 'Newer rules' });
    const installed = await until(replacement, (r) => ['INSTALLED', 'CANCELLED'].includes(r.status));
    expect(installed).toMatchObject({ status: 'INSTALLED', failure: null });
    expect(await nodes.bi.installedModule(rd.group, rd.hook, 'RdObligation')).toBe(installed.address);
    expect(installed.address).not.toBe(before);

    // The new module holds the entry: its bank's signature takes it out.
    await instruct(bri, briOperator, briApprover, 'rd.transfer.cancel', { transferId: id, reason: 'Paid another way' });
    await reach(id, (t) => t.status === 'CANCELLED');
    const payer = await nodes.bri.resolveSigningIdentity('bri.rd.settlement');
    expect(await nodes.bi.rdDebitTurn(rd.group, rd.hook, payer, Math.floor(Date.now() / 1000), [])).toEqual({ next: null, refusedPayee: [] });
    evidence.installed = installed;
  }, minutes(12));

  test('an entry whose time ended on Besu is rejected, and no longer holds up the next', async () => {
    // Signed as Bank BRI's backend signs, for less time than its service hours give.
    const entry = { urgent: true, priority: 1, amount: String(9n * RP_100K), expiry: Math.floor(Date.now() / 1000) + 40, contractRef: keccakText(`${run}/short`), nonce: keccakText(`${run}/short/nonce`) };
    const [payer, payee] = [await nodes.bri.resolveSigningIdentity('bri.rd.settlement'), await nodes.mandiri.resolveSigningIdentity('mandiri.rd.settlement')];
    const digest = rdDigests(rd.noto, 1337).debit({ ...entry, kind: transferKind, payer, payee, notBefore: 0, purposeCode: purposeBytes('CASH') });
    const id = crypto.randomUUID();
    await bi.stack.pool.query(
      `INSERT INTO rd_debit (payer, transfer_id, payee, urgent, priority, amount, expiry, purpose_code, contract_ref, nonce, signature)
       VALUES ('bri', $1, 'mandiri', $2, $3, $4, to_timestamp($5), 'CASH', $6, $7, $8)`,
      [id, entry.urgent, entry.priority, entry.amount, entry.expiry, entry.contractRef, entry.nonce, await nodes.bri.signDigest('bri.rd.settlement', digest)],
    );
    // The same terms under another number, with a signature that is not over them: refused for good.
    const forged = crypto.randomUUID();
    await bi.stack.pool.query(
      `INSERT INTO rd_debit (payer, transfer_id, payee, urgent, priority, amount, expiry, purpose_code, contract_ref, nonce, signature)
       SELECT payer, $2, payee, urgent, priority, amount, expiry, purpose_code, contract_ref, $3, signature FROM rd_debit WHERE transfer_id = $1`,
      [id, forged, keccakText(`${run}/forged`)],
    );
    await waiting(id, /Not enough RD/);
    const refused = (await until(() => bi.stack.pool.query('SELECT status, reason FROM rd_debit WHERE transfer_id = $1', [forged]), (r) => r.rows[0].status !== 'RECEIVED')).rows[0];
    expect(refused).toEqual({ status: 'REJECTED', reason: 'The RD obligation module refused it: InvalidSignature' });
    await mintRd(nodes.bi, `${run}/rd-queue/third`, rd, 'bri', RP_100K);
    const behind = await pay(RP_100K);
    const ended = await until(
      async () => (await bi.stack.pool.query('SELECT status, reason FROM rd_debit WHERE transfer_id = $1', [id])).rows[0] as { status: string; reason: string },
      (d) => d.status !== 'WAITING',
    );
    expect(ended).toEqual({ status: 'REJECTED', reason: 'Its time ended before it could be paid' });
    await reach(behind, (t) => t.status === 'SETTLED');
    evidence.ended = ended;
  }, minutes(10));

  test('a lock needs the acceptance of its payee, which withdraws it after the deadline', async () => {
    await mintRd(nodes.bi, `${run}/rd-queue/fourth`, rd, 'bri', RP_100K);
    await until(held, (b) => b.bri === RP_100K);
    const to = [{ to: 'mandiri.rd.settlement@mandiri', amount: String(RP_100K) }];
    const without = await nodes.bri.createTransferLock(`${run}/rd-queue/without`, rd.noto, 'bri.rd.settlement', to, '0x').then(() => null, (err: Error) => err.message);
    expect(without).toMatch(reverted('NotAccepted'));

    const accepted = await acceptedBy(nodes.mandiri, rd.noto, String(RP_100K), 45);
    await nodes.bri.createTransferLock(`${run}/rd-queue/accepted`, rd.noto, 'bri.rd.settlement', to, accepted.data);
    expect(await nodes.bi.rdAcceptance(rd.group, rd.hook, accepted.digest)).toEqual({ openAmount: String(RP_100K), delegated: false });
    const { terms } = accepted;
    await bi.stack.pool.query('INSERT INTO rd_acceptance_withdrawal (payee, nonce, payer, amount, deadline, signature) VALUES ($1, $2, $3, $4, $5, $6)', [
      'mandiri', terms.nonce, 'bri', terms.amount, terms.deadline, await nodes.mandiri.signDigest('mandiri.rd.settlement', rdDigests(rd.noto, 1337).withdrawal(accepted.digest)),
    ]);
    await until(async () => (await bi.stack.pool.query('SELECT 1 FROM rd_acceptance_withdrawal WHERE done_at IS NOT NULL')).rowCount, (n) => n === 1);
    // The module holds it as withdrawn: a second withdrawal finds nothing.
    const again = await nodes.bi
      .sendToHook(`${run}/rd-queue/again`, rd.group, rd.hook, rdSigningIdentities.operator, 'withdrawAcceptance', [
        accepted.digest,
        await nodes.mandiri.signDigest('mandiri.rd.settlement', rdDigests(rd.noto, 1337).withdrawal(accepted.digest)),
      ])
      .then(() => null, (err: Error) => `${err.message} ${(err.cause as Error | undefined)?.message ?? ''}`);
    expect(again).toMatch(reverted('NotWaiting'));
    evidence.acceptance = { without, terms, again };
  }, minutes(8));
});
