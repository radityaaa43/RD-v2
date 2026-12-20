// What a DvP needs on the devnet, deployed for one S3 run: the public contracts, whose lease holds for the run, RD and one SRBI
// Series, both through a BI backend's own sagas. Bank BRI and the Series' first holder are eligible and hold RD, and the
// holder was issued SRBI_ISSUED of the Series by a Primary Award.
import { expect } from 'vitest';
import { besuAdapter } from '../src/besu.ts';
import { dfabiSigningIdentities } from '../src/instances.ts';
import { ipfsAdapter } from '../src/ipfs.ts';
import type { DfabiPolicyMethod, PaladinAdapter } from '../src/paladin.ts';
import { credentials, peerEntry, startPeerStack } from '../test/peer-stack.ts';
import { approvedRdPolicyChange } from '../test/rd-policy-change.ts';
import type { Session } from '../test/stack.ts';
import { approvedNotoBaseline, AWARD_CASH, deployContracts, issue, type LedgerInstance, leaseForTheRun, mintRd, nodeOf, onLedger, runId } from './devnet.ts';

type Stack = Awaited<ReturnType<typeof startPeerStack>>;
const minutes = (n: number) => n * 60_000;
/** Rp1,000,000,000 at ledger scale 4: the SRBI Denomination (its Product's). */
export const DENOMINATION = 10_000_000_000_000n;
export const SRBI_ISSUED = 20n * DENOMINATION;
/** What Bank BRI holds of RD once the fixture is deployed. */
export const RD_MINTED = 50n * DENOMINATION;
export const calendar = { identifier: 'IDJA', version: 1, effectiveDate: '2026-01-01', timezone: 'Asia/Jakarta', businessDays: [1, 2, 3, 4, 5], holidays: [], cutOffWarning: '23:59' };
export const rdTerms = { tokenName: 'Rupiah Digital', symbol: 'RD', currency: 'IDR', ledgerScale: 4, mockRtgsConversionAccount: 'bi.rd.technical', businessCalendar: 'IDJA-2026-v1' };

/** Runs an approved Asset Instance's deployment saga through BI's API to ACTIVE. */
export async function deployInstance(app: Stack['stack']['app'], operator: Session, approver: Session, payload: object) {
  const { id } = (await app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload })).json();
  await app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
  await app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
  for (const deadline = Date.now() + minutes(15); ; await new Promise((r) => setTimeout(r, 1000))) {
    const instance = (await app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json();
    if (instance.status === 'ACTIVE') return instance;
    if (instance.failure || Date.now() > deadline) throw new Error(`the Asset Instance is ${instance.status}: ${instance.failure}`);
  }
}

/**
 * RD for a bank through its own issuance request (spec §5.2), so the Mock RTGS and BI's records account for it, as a test
 * needs whose BI backend reconciles. `exchange` carries the Business Messages both ways.
 */
export async function requestRd(bank: Stack, exchange: () => Promise<unknown>, amount: bigint) {
  const { app, signIn } = bank.stack;
  const [operator, approver] = [await signIn('bank.operator'), await signIn('bank.approver')];
  const get = async (url: string) => (await app.inject({ method: 'GET', url, cookies: operator.cookies })).json();
  const until = async (done: () => Promise<boolean>) => {
    for (const deadline = Date.now() + minutes(5); !(await done()); await new Promise((r) => setTimeout(r, 1000))) {
      if (Date.now() > deadline) throw new Error('the bank never received the RD it asked for');
      await exchange();
    }
  };
  await until(async () => (await get('/v1/asset-registry')).items?.some((i: { seriesCode: string; status: string }) => i.seriesCode === 'RD' && i.status === 'ACTIVE'));
  const balance = async () => BigInt((await get('/v1/rd/balance')).balance);
  const before = await balance();
  const made = await app.inject({ method: 'POST', url: '/v1/instructions', ...operator, payload: { operation: 'rd.issuance', payload: { amount: amount.toString() } } });
  expect(made.statusCode, made.body).toBe(201);
  const approved = await app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...approver });
  expect(approved.statusCode, approved.body).toBe(200);
  await until(async () => (await balance()) === before + amount);
}

/**
 * Runs `settle`, which issues `nominal` to the bank, and leaves in BI's records the Award it stands for, so that BI's
 * reconciliation finds the Series as its records say. `trancheReference` is a Tranche BI's backend knows.
 */
export async function issueOnRecord(bi: Stack, trancheReference: string, instanceId: string, bank: string, nominal: bigint, settle: () => Promise<void>) {
  const reference = `AW-${trancheReference}-${bank}`;
  // Recovering while it settles: BI's flow leaves it alone, and a difference meanwhile is a settlement under way.
  await bi.stack.pool.query(
    `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference, nominal, price,
                                settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history)
     SELECT $1, $2, gen_random_uuid(), gen_random_uuid(), series_code, instance_id, $3, $3, $4, '100', $4::numeric * 10000, '2026-07-15', 1, now(), '0x', '0x', 'RECOVERY_PENDING', '[]'
       FROM asset_instance WHERE lower(instance_id) = lower($5)`,
    [reference, bank, trancheReference, String(nominal / 10_000n), instanceId],
  );
  await settle();
  await bi.stack.pool.query(`UPDATE primary_award SET status = 'SETTLED' WHERE award_reference = $1`, [reference]);
}

export async function deploySettlementFixture(nodes: { bi: PaladinAdapter; bri: PaladinAdapter; mandiri: PaladinAdapter }, holder: 'bri' | 'mandiri') {
  const contracts = await deployContracts('settlement-fixture', leaseForTheRun);
  const biCreds = credentials('bi');
  const biStack = await startPeerStack(
    'bi',
    biCreds,
    { paladin: nodes.bi, besu: besuAdapter(nodeOf('bi').besuUrl), ipfs: ipfsAdapter(nodeOf('bi').ipfsUrl) },
    { ...contracts, registryPollMs: 2000, ledgerPollMs: 1000, notoBaseline: await approvedNotoBaseline() },
  );
  // BI's peer directory holds every bank of the approved configuration; a test reloads it with those that run.
  await biStack.reloadPeers(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1')));
  const { app, pool, signIn } = biStack.stack;
  await pool.query('INSERT INTO calendar_version (version, calendar) VALUES (1, $1)', [calendar]);
  const [operator, approver, policyAdmin] = [await signIn('bi.operator'), await signIn('bi.approver'), await signIn('bi.policy-admin')];
  const post = async (url: string, session: Session, payload?: object) => (await app.inject({ method: 'POST', url, ...session, payload })).json();

  const rd = onLedger(await deployInstance(app, operator, approver, { terms: rdTerms }));
  for (const organizationId of ['bri', 'mandiri']) {
    const change = { change: 'eligibility', organizationId, wallet: `${organizationId}.rd.settlement`, eligible: true };
    expect(await approvedRdPolicyChange(app, policyAdmin, approver, change, minutes(2))).not.toBeNull();
  }

  const product = await post('/v1/products', operator, { name: `SRBI ${runId}`, preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' });
  await post(`/v1/products/${product.id}/approve`, approver);
  const { id: seriesId } = await post('/v1/series', operator, { productId: product.id, terms: { name: `SRBI ${runId}`, tokenSymbol: 'SRBIDVP', issueDate: '2027-01-08', maturityDate: '2027-07-09' } });
  await post(`/v1/series/${seriesId}/submit`, operator);
  await post(`/v1/series/${seriesId}/approve`, approver);
  const deployed = await deployInstance(app, operator, approver, { seriesId });
  const srbi: LedgerInstance & { seriesCode: string } = { ...onLedger(deployed), seriesCode: deployed.seriesCode };

  /** A policy change on the SRBI hook from `bi.policy.admin`, as its next `policyVersion`. */
  let change = 0;
  const srbiPolicy = (method: DfabiPolicyMethod, args: unknown[]) =>
    nodes.bi.dfabiPolicyChange(`${runId}/srbi-policy/${++change}`, srbi.group, srbi.hook, dfabiSigningIdentities.policyAdmin, method, args);
  const address = async (node: PaladinAdapter, name: string) => (await node.resolveSigningIdentity(name)).toLowerCase();
  const wallets = {
    treasury: await address(nodes.bi, 'bi.rd.treasury'),
    briHolding: await address(nodes.bri, 'bri.dfabi.holding'),
    briSettlement: await address(nodes.bri, 'bri.rd.settlement'),
    mandiriHolding: await address(nodes.mandiri, 'mandiri.dfabi.holding'),
    mandiriSettlement: await address(nodes.mandiri, 'mandiri.rd.settlement'),
  };
  for (const wallet of [wallets.briHolding, wallets.mandiriHolding]) await srbiPolicy('setEligible', [wallet, true]);
  await srbiPolicy('setMarketOpen', [true]);

  await mintRd(nodes.bi, `${runId}/rd/bri`, rd, 'bri', RD_MINTED + (holder === 'bri' ? AWARD_CASH : 0n));
  if (holder === 'mandiri') await mintRd(nodes.bi, `${runId}/rd/mandiri`, rd, 'mandiri', AWARD_CASH);
  await issue(nodes, `${runId}/issue`, contracts, rd, srbi, holder, SRBI_ISSUED);

  /** What a hook's mirror counts as a Wallet's: free and locked together. */
  const mirror = async (inst: LedgerInstance, wallet: string) => BigInt((await nodes.bi.hookMirror(inst.group, inst.hook, [wallet])).balances[wallet] ?? '0');

  return { contracts, rd, srbi, wallets, srbiPolicy, mirror, biStack, biCreds };
}
