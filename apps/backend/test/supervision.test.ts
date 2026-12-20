// S1: supervisory visibility (#107, spec §8.2, §8.4, FR-15, AC-15.1). BI's backend on a scripted Paladin node that holds, as
// notary, every Noto state of RD and of a Series: Bank BRI's, Bank Mandiri's and BI's own. Only the BI Supervisor reads that
// notary view, and each read is audited.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { businessRoles } from '../src/roles.ts';
import { createPeerDirectory } from '../src/peers.ts';
import { credentials, peerEntry } from './peer-stack.ts';
import { ScriptedLedger, scriptedPaladin } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';

const RP_100K = 1_000_000_000n; // Rp100,000 at ledger scale 4
const rdNoto = '0x00000000000000000000000000000000000000d1';
const seriesNoto = '0x00000000000000000000000000000000000000d2';
const perAtom = '0x00000000000000000000000000000000000000e1';
const tx = (n: number) => `0x${String(n).padStart(64, '0')}`;

describe('the supervisory view of the ledger BI sees as notary', () => {
  const ledger = new ScriptedLedger();
  const at = (node: string, wallet: string) => ledger.addressOf(node, wallet);
  let bi: Awaited<ReturnType<typeof startStack>>;
  let supervisor: Session;

  beforeAll(async () => {
    bi = await startStack('bi', {
      paladin: scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger),
      peers: createPeerDirectory(['bri', 'mandiri', 'bca'].map((id) => peerEntry(credentials(id), 'https://127.0.0.1:1'))),
    });
    for (const [instanceId, seriesCode, noto] of [
      ['0x01', 'RD', rdNoto],
      ['0x02', 'SRBI-2026-01', seriesNoto],
    ]) {
      await bi.pool.query(
        `INSERT INTO registry_instance (instance_id, series_code, terms_version, terms_manifest_cid, module_version, noto_address, group_address, hook_address, status, registered_block)
         VALUES ($1, $2, '1', 'cid', 'v1', $3, '0x0', '0x0', 'ACTIVE', 1)`,
        [instanceId, seriesCode, noto],
      );
    }
    // RD: Bank BRI paid Bank Mandiri Rp300,000 out of Rp1,000,000; a per-atom identity holds one raw unit.
    ledger.fund(rdNoto, at('bri', 'bri.rd.settlement'), 7n * RP_100K);
    ledger.fund(rdNoto, at('mandiri', 'mandiri.rd.settlement'), 3n * RP_100K);
    ledger.fund(rdNoto, perAtom, 1n);
    ledger.states.set('in', { noto: rdNoto, owner: at('bri', 'bri.rd.settlement'), amount: 10n * RP_100K, spent: true, holders: ['bri', 'bi'] });
    ledger.states.set('out', { noto: rdNoto, owner: at('mandiri', 'mandiri.rd.settlement'), amount: 3n * RP_100K, spent: false, holders: ['mandiri', 'bi'] });
    ledger.states.set('change', { noto: rdNoto, owner: at('bri', 'bri.rd.settlement'), amount: 7n * RP_100K, spent: false, holders: ['bri', 'bi'] });
    ledger.transfers.push({ noto: rdNoto, transactionHash: tx(1), blockNumber: 5, logIndex: 0, inputs: ['in'], outputs: ['out', 'change'] });
    // The Series: 1,000 issued to Bank Mandiri, which sold Bank BRI 100.
    ledger.fund(seriesNoto, at('mandiri', 'mandiri.dfabi.holding'), 900n);
    ledger.fund(seriesNoto, at('bri', 'bri.dfabi.holding'), 100n);
    ledger.states.set('minted', { noto: seriesNoto, owner: at('mandiri', 'mandiri.dfabi.holding'), amount: 1000n, spent: true, holders: ['mandiri', 'bi'] });
    ledger.transfers.push({ noto: seriesNoto, transactionHash: tx(2), blockNumber: 3, logIndex: 0, inputs: [], outputs: ['minted'] });
    supervisor = await bi.signIn('bi.supervisor');
  });
  afterAll(() => bi?.stop());

  const read = (session: Session) => bi.app.inject({ method: 'GET', url: '/v1/supervision/ledger', cookies: session.cookies });

  it("shows the BI Supervisor every bank's holdings and every movement with its parties and amounts, across Asset Instances (AC-15.1)", async () => {
    const res = await read(supervisor);

    expect(res.statusCode).toBe(200);
    expect(res.json().instances).toEqual([
      {
        instanceId: '0x01',
        seriesCode: 'RD',
        noto: rdNoto,
        status: 'ACTIVE',
        total: String(10n * RP_100K + 1n),
        holdings: [
          { owner: at('bri', 'bri.rd.settlement'), organizationId: 'bri', wallet: 'bri.rd.settlement', amount: String(7n * RP_100K) },
          { owner: at('mandiri', 'mandiri.rd.settlement'), organizationId: 'mandiri', wallet: 'mandiri.rd.settlement', amount: String(3n * RP_100K) },
          { owner: perAtom, organizationId: null, wallet: null, amount: '1' },
        ],
      },
      {
        instanceId: '0x02',
        seriesCode: 'SRBI-2026-01',
        noto: seriesNoto,
        status: 'ACTIVE',
        total: '1000',
        holdings: [
          { owner: at('mandiri', 'mandiri.dfabi.holding'), organizationId: 'mandiri', wallet: 'mandiri.dfabi.holding', amount: '900' },
          { owner: at('bri', 'bri.dfabi.holding'), organizationId: 'bri', wallet: 'bri.dfabi.holding', amount: '100' },
        ],
      },
    ]);
    // Newest first.
    expect(res.json().movements).toEqual([
      {
        seriesCode: 'RD',
        transactionHash: tx(1),
        blockNumber: 5,
        kind: 'transfer',
        from: { owner: at('bri', 'bri.rd.settlement'), organizationId: 'bri', wallet: 'bri.rd.settlement' },
        to: { owner: at('mandiri', 'mandiri.rd.settlement'), organizationId: 'mandiri', wallet: 'mandiri.rd.settlement' },
        amount: String(3n * RP_100K),
      },
      {
        seriesCode: 'SRBI-2026-01',
        transactionHash: tx(2),
        blockNumber: 3,
        kind: 'mint',
        from: null,
        to: { owner: at('mandiri', 'mandiri.dfabi.holding'), organizationId: 'mandiri', wallet: 'mandiri.dfabi.holding' },
        amount: '1000',
      },
    ]);
  });

  it('audits each read with who read it', async () => {
    await read(supervisor);

    const { rows } = await bi.pool.query("SELECT actor_id, outcome FROM audit_event WHERE action = 'supervisor-read' AND target = 'GET /v1/supervision/ledger'");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.actor_id === supervisor.user.id && r.outcome === 'allowed')).toBe(true);
  });

  it('refuses every other BI Business Role: a BI Operator or Approver sees only its own business (spec §8.4)', async () => {
    for (const role of businessRoles.bi.filter((r) => r !== 'bi.supervisor')) {
      const res = await read(await bi.signIn(role));
      expect(`${role} ${res.statusCode}`).toBe(`${role} 403`);
    }
  });
});

describe('a bank backend', () => {
  it('serves no supervisory view: a bank sees only its own Organization', async () => {
    const bank = await startStack('bank');
    try {
      const res = await bank.app.inject({ method: 'GET', url: '/v1/supervision/ledger', cookies: (await bank.signIn('bank.viewer')).cookies });
      expect(res.statusCode).toBe(404);
    } finally {
      await bank.stop();
    }
  });
});
