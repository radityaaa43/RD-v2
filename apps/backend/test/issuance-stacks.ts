// RD Issuance at S1: BI's and Bank BRI's backends with their peer listeners, the real Mock RTGS, and scripted Paladin nodes
// on one shared ledger that enforces the RD core hook. RD is deployed and active before any issuance (spec §5.1).
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { expect } from 'vitest';
import type { AppOptions } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { mockRtgsAdapter, type MockRtgsAdapter } from '../src/mock-rtgs.ts';
import { apiToken, startMockRtgs } from '../../../services/mock-rtgs/test/stack.ts';
import { call, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { approvedRdPolicyChange } from './rd-policy-change.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedFactory, scriptedGuard, scriptedPaladin, ScriptedLedger, type PaladinScript } from './scripted-paladin.ts';
import type { Session } from './stack.ts';

const rdTerms = {
  tokenName: 'Rupiah Digital',
  symbol: 'RD',
  currency: 'IDR',
  ledgerScale: 4,
  mockRtgsConversionAccount: 'bi.rd.technical',
  businessCalendar: 'IDJA-2026-v1',
};

export type PeerStack = Awaited<ReturnType<typeof startPeerStack>>;

export interface Conversion {
  id: string;
  requestId: string;
  organizationId: string;
  wallet: string;
  amount: string;
  conversionReference: string | null;
  commitment: string | null;
  status: string;
  history: { status: string; at: string }[];
  ledger: { transactionHash: string; blockNumber: number } | null;
  failure: string | null;
  overdueAt: string | null;
  attempt: {
    attemptNumber: number;
    status: string;
    parties: string[];
    policy: { dTradeMs: number | null; recoveryGracePeriodMs: number };
    escalatedAt: string | null;
    deadline: string;
    idempotencyKeys: Record<string, string>;
    transactions: Record<string, { transactionHash: string }>;
  } | null;
  actions: string[];
}

/** Polls until `done` holds: by the clock, not a count of polls, so a loaded run waits as long as an idle one. */
export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (const deadline = Date.now() + 10_000; !done(value) && Date.now() < deadline; ) {
    await new Promise((r) => setTimeout(r, 10));
    value = await read();
  }
  if (!done(value)) throw new Error(`never reached the expected state; last ${JSON.stringify(value)}`);
  return value;
}

/** The lease guard every S1 stack binds its hooks to (spec §9.6); the scripted ledger keeps its lease. */
export const leaseGuardAddress = '0x00000000000000000000000000000000000ea5e0';
/** The public contracts every core hook calls on Besu. */
export const hookContracts = { leaseGuardAddress, mandateGuardAddress: '0x00000000000000000000000000000000000a0da7', awardPaymentsAddress: '0x00000000000000000000000000000000000a0a4d' };

/** RD, approved by a second person, deployed and active: what every Series is paid in. */
export async function deployRd(app: PeerStack['stack']['app'], operator: Session, approver: Session) {
  const { id } = (await app.inject({ method: 'POST', url: '/v1/asset-instances', ...operator, payload: { terms: rdTerms } })).json();
  await app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/submit`, ...operator });
  await app.inject({ method: 'POST', url: `/v1/asset-instances/${id}/approve`, ...approver });
  return until(
    async () => (await app.inject({ method: 'GET', url: `/v1/asset-instances/${id}`, cookies: operator.cookies })).json(),
    (i) => i.status === 'ACTIVE',
  );
}

export async function startIssuanceStacks(
  wrapRtgs: (adapter: MockRtgsAdapter) => MockRtgsAdapter = (a) => a,
  briConfig: Partial<Config> = {},
  biConfig: Partial<Config> = {},
  biAdapters: Partial<AppOptions> = {},
  briAdapters: Partial<AppOptions> = {},
) {
  const biCreds = credentials('bi');
  const briCreds = credentials('bri');
  const ledger = new ScriptedLedger();
  const biScript: PaladinScript = { node: 'bi', blockHeight: 1, submitted: [] };
  const biPaladin = scriptedPaladin(biScript, ledger);
  const registry = deployScriptedRegistry(biScript, ledger, 'bi.asset.registrar');
  const rtgs = await startMockRtgs();
  await rtgs.app.listen({ host: '127.0.0.1', port: 0 });
  const mockRtgs = mockRtgsAdapter(`http://127.0.0.1:${(rtgs.app.server.address() as AddressInfo).port}`, apiToken);
  // Every Organization's settlement guard and atom factory: each party verifies an atom against both before it delegates.
  const polling = { assetRegistryAddress: registry, registryPollMs: 20, ledgerPollMs: 20, settlementGuardAddress: scriptedGuard, atomFactoryAddress: scriptedFactory };
  const briScript: PaladinScript = { node: 'bri', blockHeight: 1, submitted: [] };
  const [bi, bri] = await Promise.all([
    startPeerStack('bi', biCreds, { paladin: biPaladin, besu: scriptedBesu(ledger), ipfs: scriptedIpfs(), mockRtgs: wrapRtgs(mockRtgs), ...biAdapters }, { ...polling, notoBaseline: ledger.baseline, ...hookContracts, ...biConfig }),
    startPeerStack('bank', briCreds, { paladin: scriptedPaladin(briScript, ledger), besu: scriptedBesu(ledger), ...briAdapters }, { ...polling, ...briConfig }),
  ]);
  // BI's peer directory holds every bank of the approved configuration; only Bank BRI runs here.
  await bi.reloadPeers([peerEntry(briCreds, bri.url), ...['mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))]);
  await bri.reloadPeers([peerEntry(biCreds, bi.url)]);
  const [biOperator, biApprover, briOperator, briApprover] = await Promise.all([
    bi.stack.signIn('bi.operator'),
    bi.stack.signIn('bi.approver'),
    bri.stack.signIn('bank.operator'),
    bri.stack.signIn('bank.approver'),
  ]);

  const instance = await deployRd(bi.stack.app, biOperator, biApprover);
  // RD is issued only to an eligible Wallet.
  const policyAdmin = await bi.stack.signIn('bi.policy-admin');
  expect(await approvedRdPolicyChange(bi.stack.app, policyAdmin, biApprover, { change: 'eligibility', organizationId: 'bri', wallet: 'bri.rd.settlement', eligible: true })).not.toBeNull();
  // Bank BRI knows RD only from AssetRegistry.
  await until(
    async () => (await bri.stack.app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: briOperator.cookies })).json().items,
    (items: { status: string }[]) => items.some((i) => i.status === 'ACTIVE'),
  );

  const conversions = async (stack: PeerStack, session: Session) =>
    (await stack.stack.app.inject({ method: 'GET', url: '/v1/conversions?limit=100', cookies: session.cookies })).json().items as Conversion[];
  const atBi = async (requestId: string) => (await conversions(bi, biOperator)).filter((c) => c.requestId === requestId);
  const atBri = async (requestId: string) => (await conversions(bri, briOperator)).find((c) => c.requestId === requestId);

  return {
    ledger,
    biScript,
    briScript,
    polling,
    hook: instance.hook as string,
    noto: instance.noto as string,
    rtgs,
    mockRtgs,
    bi,
    bri,
    biCreds,
    briCreds,
    biOperator,
    biApprover,
    briOperator,
    briApprover,
    atBi,
    atBri,
    biUntil: async (requestId: string, done: (c: Conversion) => boolean) => (await until(() => atBi(requestId), (cs) => !!cs[0] && done(cs[0])))[0]!,
    balance: async () => (await bri.stack.app.inject({ method: 'GET', url: '/v1/rd/balance', cookies: briOperator.cookies })).json(),
    giro: async () => BigInt((await mockRtgs.accounts()).find((a) => a.id === 'giro.bri')!.balance),
    /** A Bank Operator requests RD Issuance and a Bank Approver approves it; returns the requestId. */
    async requestIssuance(amount: string) {
      const made = await bri.stack.app.inject({ method: 'POST', url: '/v1/instructions', ...briOperator, payload: { operation: 'rd.issuance', payload: { amount } } });
      expect(made.statusCode).toBe(201);
      const approved = await bri.stack.app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...briApprover });
      expect(approved.statusCode).toBe(200);
      return made.json().id as string;
    },
    /** A conversion.request from Bank BRI straight to BI's peer listener. */
    async sendRequest(payload: Record<string, unknown>) {
      const res = await call(bi.url, briCreds, 'POST', '/v1/messages', signed(briCreds, 'bi', { messageType: 'conversion.request', payload }));
      expect(res.status).toBe(202);
    },
    /** BI first: Mock RTGS waits for BI's open requests before it closes. */
    async stop() {
      await Promise.all([bi.stop(), bri.stop()]);
      await rtgs.stop();
    },
  };
}

/** Two persons declare an instance the integrity monitor found COMPROMISED: the ledger then holds it so, for good. */
export async function declareCompromised(app: PeerStack['stack']['app'], operator: Session, approver: Session, instanceId: string) {
  const made = await app.inject({ method: 'POST', url: '/v1/instructions', ...operator, payload: { operation: 'instance.declare-compromised', payload: { instanceId } } });
  expect(made.statusCode, made.body).toBe(201);
  const approved = await app.inject({ method: 'POST', url: `/v1/instructions/${made.json().id}/approve`, ...approver });
  expect(approved.statusCode, approved.body).toBe(200);
  return until(
    async () => (await app.inject({ method: 'GET', url: '/v1/asset-registry', cookies: operator.cookies })).json().items.find((r: { instanceId: string }) => r.instanceId === instanceId),
    (r) => r?.status === 'COMPROMISED',
  );
}

/** A Series' distribution records, as its Primary Awards leave them: reconciliation finds in them what the scripted Noto holds. */
export async function distributed(pool: pg.Pool, assetInstanceId: string, instanceId: string, settled: number) {
  const reference = `T-${instanceId.slice(2, 10)}`;
  await pool.query(
    `WITH u AS (SELECT array_agg(id ORDER BY id) AS ids FROM app_user),
          t AS (INSERT INTO tranche (asset_instance_id, tranche_reference, cap, status, maker_id, checker_id) SELECT $1, $2, $3, 'APPROVED', ids[1], ids[2] FROM u RETURNING id)
     INSERT INTO mint_authorization (tranche_id, amount, status, maker_id, checker_id) SELECT t.id, $3, 'APPROVED', ids[1], ids[2] FROM t, u`,
    [assetInstanceId, reference, settled],
  );
  await pool.query(
    `INSERT INTO primary_award (award_reference, organization_id, auction_id, bid_id, series_code, series_instance, rd_instance, tranche_reference, nominal, price,
                                settlement_amount, settlement_date, calendar_version, deadline, salt, commitment, status, history)
     SELECT 'AW-' || $1, 'bri', gen_random_uuid(), gen_random_uuid(), series_code, instance_id, $1, $1, $2, '100', $2::numeric * 10000, '2027-01-15', 1, now(), '0x', '0x', 'SETTLED', '[]'
       FROM asset_instance WHERE id = $3`,
    [reference, settled, assetInstanceId],
  );
}

export type IssuanceStacks = Awaited<ReturnType<typeof startIssuanceStacks>>;

/**
 * Makes BI's ledger refuse the first try of every write whose key matches `writes`, and each retry due at once: the flow must
 * then finish on its own.
 */
export async function refuseFirstTries(s: Pick<IssuanceStacks, 'bi' | 'biScript'>, writes: string) {
  s.biScript.refuse = new RegExp(`^(${writes})(?<!/retry-\\d+)$`);
  await retryAtOnce(s.bi.stack.pool);
}

/** Refused writes go again at the next poll instead of a minute or more later. */
export async function retryAtOnce(pool: pg.Pool) {
  await pool.query(`
    CREATE FUNCTION retry_at_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.next_attempt_at := now(); RETURN NEW; END $$;
    CREATE TRIGGER retry_at_once BEFORE INSERT OR UPDATE ON ledger_write FOR EACH ROW EXECUTE FUNCTION retry_at_once();`);
}

/** The kinds of write BI sent again after a refusal: their keys without the ids. */
export const retriedWrites = async (s: Pick<IssuanceStacks, 'bi'>) =>
  [...new Set((await s.bi.stack.pool.query<{ write_key: string }>('SELECT write_key FROM ledger_write')).rows.map((r) => r.write_key.split('/').filter((part) => /^[a-z-]+$/.test(part)).join('/')))].sort();
