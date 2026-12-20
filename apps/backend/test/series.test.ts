// Series management (S1): terms under maker-checker and, for SBN, the Issuer Representative; the BDT document and the
// Terms Manifest pinned and verified on approval; every approved change a new version (spec §2.1, §2.5, §2.10, §5.1
// steps 2-3, AC-02.2, AC-02.3, AC-N02.1).
import { keccak256, toUtf8Bytes } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateBdt } from '../src/bdt.ts';
import { documentCid, type IpfsAdapter } from '../src/ipfs.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';
import { deployScriptedRegistry, scriptedPaladin, ScriptedLedger } from './scripted-paladin.ts';
import { startStack, type Session } from './stack.ts';

type Stack = Awaited<ReturnType<typeof startStack>>;

const srbiTerms = { name: 'SRBI 2027 Seri 1', tokenSymbol: 'SRBI001', issueDate: '2027-01-08', maturityDate: '2027-07-09' };
const sbnTerms = {
  name: 'SBN Simulasi FR-SIM 2029',
  tokenSymbol: 'SBNSIM001',
  issueDate: '2027-01-15',
  maturityDate: '2029-03-15',
  couponRate: '6.375',
  firstCouponDate: '2027-09-15',
};

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** BI's backend on a scripted ledger and swarm; `ipfsDown` takes its IPFS node away. */
async function biEnvironment() {
  const ledger = new ScriptedLedger();
  const swarm = new Map<string, Uint8Array>();
  const node = scriptedIpfs(swarm);
  const ipfs = { down: false };
  const adapter: IpfsAdapter = {
    add: (d) => (ipfs.down ? Promise.reject(new Error('IPFS down (scripted)')) : node.add(d)),
    cat: (cid) => node.cat(cid),
  };
  const paladin = scriptedPaladin({ node: 'bi', blockHeight: 1 }, ledger);
  const registry = deployScriptedRegistry({ node: 'bi', blockHeight: 1 }, ledger, 'bi.asset.registrar');
  const stack = await startStack('bi', { paladin, ipfs: adapter }, { assetRegistryAddress: registry, registryPollMs: 20, chainId: 31337 });
  const sessions = {
    operator: await stack.signIn('bi.operator'),
    approver: await stack.signIn('bi.approver'),
    issuer: await stack.signIn('bi.issuer-rep'),
  };
  const post = (url: string, session: Session, payload?: object) => stack.app.inject({ method: 'POST', url, ...session, payload });
  const product = async (name: string, preset: 'SRBI' | 'SBN') => {
    const made = (await post('/v1/products', sessions.operator, { name, preset, contractModule: 'cashflow-module/1.0.0' })).json() as { id: string; name: string };
    await post(`/v1/products/${made.id}/approve`, sessions.approver);
    return made;
  };
  return { stack, ledger, swarm, ipfs, paladin, registry, sessions, post, product };
}

describe('Series under maker-checker (SRBI)', () => {
  let env: Awaited<ReturnType<typeof biEnvironment>>;
  let srbi: { id: string; name: string };
  beforeAll(async () => {
    env = await biEnvironment();
    srbi = await env.product('SRBI', 'SRBI');
  });
  afterAll(() => env.stack.stop());

  const create = (terms: object = srbiTerms) => env.post('/v1/series', env.sessions.operator, { productId: srbi.id, terms });
  const prepared = async (terms: object = srbiTerms) => {
    const { id } = (await create(terms)).json();
    expect((await env.post(`/v1/series/${id}/submit`, env.sessions.operator)).statusCode).toBe(200);
    return id as string;
  };

  it('is created by a BI Operator as a draft, coded from the Product pattern, with the Product default Denomination', async () => {
    const res = await create();

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      productId: srbi.id,
      productName: 'SRBI',
      seriesCode: 'SRBI-001',
      status: 'DRAFT',
      termsVersion: 1,
      terms: { ...srbiTerms, denomination: '1000000000' },
      inForce: null,
    });
    expect((await create()).json().seriesCode).toBe('SRBI-002');
  });

  it.each([
    ['a field outside the schema', { ...srbiTerms, isin: 'IDSRBI000001' }, 400],
    ['a malformed Issue Date', { ...srbiTerms, issueDate: '08/01/2027' }, 400],
    ['coupon terms on a discount Product', { ...srbiTerms, couponRate: '5', firstCouponDate: '2027-04-08' }, 422],
    ['a Maturity before the Issue Date', { ...srbiTerms, maturityDate: '2026-12-31' }, 422],
  ])('refuses terms with %s', async (_, terms, status) => {
    expect((await create(terms)).statusCode).toBe(status);
  });

  it('is submitted by its maker only, once its BDT document passes the XSDs and business validation', async () => {
    const { id } = (await create()).json();

    expect((await env.post(`/v1/series/${id}/submit`, env.sessions.approver)).statusCode).toBe(403);
    const res = await env.post(`/v1/series/${id}/submit`, env.sessions.operator);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'PENDING_APPROVAL' });
  });

  it('is approved by a BI Approver other than its maker; the Issuer Representative does not approve an SRBI Series', async () => {
    const id = await prepared();

    expect((await env.post(`/v1/series/${id}/approve`, env.sessions.operator)).statusCode).toBe(403);
    expect((await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.issuer)).statusCode).toBe(409);
    const res = await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'APPROVED', inForce: { termsVersion: 1 } });
  });

  it('pins the BDT document and the Terms Manifest on approval, each verified against its CID', async () => {
    const id = await prepared();
    const series = (await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json();
    const { bdtCid, termsManifestCid } = series.inForce;

    const bdt = env.swarm.get(bdtCid)!;
    expect(documentCid(bdt)).toBe(bdtCid);
    expect(await validateBdt(decode(bdt))).toEqual([]);
    expect(decode(bdt)).toContain(`<SecurityShortName>${series.seriesCode}</SecurityShortName>`);
    // §2.5: the DLT platform identifier is taken from the network configuration (CHAIN_ID).
    expect(decode(bdt)).toContain('<Custom>besu-qbft:31337</Custom>');
    const manifest = env.swarm.get(termsManifestCid)!;
    expect(documentCid(manifest)).toBe(termsManifestCid);
    // Exactly these fields: only information authorized for distribution goes to IPFS (spec §2.10).
    expect(JSON.parse(decode(manifest))).toEqual({
      manifestVersion: '1',
      product: { id: srbi.id, name: 'SRBI' },
      seriesCode: series.seriesCode,
      termsVersion: '1',
      bdtCid,
      extensionTerms: {
        discountConvention: 'true-discount-act-360',
        couponRounding: null,
        recordDateOffsetBusinessDays: 1,
        exCouponConvention: null,
        ledgerScale: 4,
        tokenSymbol: 'SRBI001',
      },
      businessCalendar: 'IDJA',
      businessCalendarVersion: null, // this BI holds no Business Calendar version
      configuration: { assetTemplate: 'fixed-income-bond', contractModule: 'cashflow-module/1.0.0', preset: 'SRBI' },
    });
  });

  it('records no approval when IPFS cannot pin, so nothing unpinned is ever approved', async () => {
    const id = await prepared();
    env.ipfs.down = true;
    try {
      const res = await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
      expect(res.statusCode).toBe(502);
    } finally {
      env.ipfs.down = false;
    }
    const series = (await env.stack.app.inject({ method: 'GET', url: `/v1/series/${id}`, cookies: env.sessions.approver.cookies })).json();
    expect(series).toMatchObject({ status: 'PENDING_APPROVAL', inForce: null });
    expect((await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json()).toMatchObject({ status: 'APPROVED' });
  });

  it('may be rejected by the BI Approver, after which its maker prepares a new terms version', async () => {
    const id = await prepared();

    expect((await env.post(`/v1/series/${id}/reject`, env.sessions.approver)).json()).toMatchObject({ status: 'REJECTED', inForce: null });
    const next = await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms: srbiTerms });
    expect(next.json()).toMatchObject({ status: 'DRAFT', termsVersion: 2 });
  });

  it('yields a new BDT document, Terms Manifest and CIDs for every approved change; earlier versions stay available', async () => {
    const id = await prepared();
    const first = (await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json().inForce;

    expect((await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms: { ...srbiTerms, maturityDate: '2027-10-08' } })).statusCode).toBe(201);
    // One open version at a time.
    expect((await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms: srbiTerms })).statusCode).toBe(409);
    await env.post(`/v1/series/${id}/submit`, env.sessions.operator);
    const second = (await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json().inForce;

    expect(second.termsVersion).toBe(2);
    expect(second.bdtCid).not.toBe(first.bdtCid);
    expect(second.termsManifestCid).not.toBe(first.termsManifestCid);
    expect(JSON.parse(decode(env.swarm.get(second.termsManifestCid)!))).toMatchObject({ termsVersion: '2', bdtCid: second.bdtCid });
    const detail = (await env.stack.app.inject({ method: 'GET', url: `/v1/series/${id}`, cookies: env.sessions.approver.cookies })).json();
    expect(detail.versions.map((v: { termsVersion: number; termsManifestCid: string }) => [v.termsVersion, v.termsManifestCid])).toEqual([
      [1, first.termsManifestCid],
      [2, second.termsManifestCid],
    ]);
    expect(env.swarm.has(first.termsManifestCid) && env.swarm.has(first.bdtCid)).toBe(true);
  });

  it('takes no new terms once the Series is being deployed or registered: terms are immutable (D1, §2.5, §2.6)', async () => {
    const id = await prepared();
    const { seriesCode } = (await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json();
    // A draft prepared before deployment cannot be approved after it.
    expect((await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms: { ...srbiTerms, name: 'SRBI 2027 Seri 1 (amended)' } })).statusCode).toBe(201);
    expect((await env.post(`/v1/series/${id}/submit`, env.sessions.operator)).statusCode).toBe(200);
    // The DFABI deployment saga is not here: an Asset Instance of the Series being deployed stands in for it.
    const maker = env.sessions.operator.user.id;
    await env.stack.pool.query(`INSERT INTO asset_instance (instance_id, series_code, terms, status, maker_id) VALUES ($1, $2, '{}', 'DEPLOYING', $3)`, [
      keccak256(toUtf8Bytes(seriesCode)),
      seriesCode,
      maker,
    ]);
    const approved = await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
    expect(approved.statusCode).toBe(409);
    expect(approved.json().type).toBe('urn:rd-v2:problem:terms-immutable');

    await env.stack.pool.query(`UPDATE asset_instance SET status = 'ACTIVE' WHERE series_code = $1`, [seriesCode]);
    for (const terms of [{ ...srbiTerms, denomination: '500000000' }, { ...srbiTerms, name: 'SRBI 2027 Seri 1 (amended again)' }]) {
      const changed = await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms });
      expect(changed.statusCode).toBe(409);
      expect(changed.json().type).toBe('urn:rd-v2:problem:terms-immutable');
    }
  });
});

describe('SBN Series and the Issuer Representative (AC-02.2)', () => {
  let env: Awaited<ReturnType<typeof biEnvironment>>;
  let sbn: { id: string };
  beforeAll(async () => {
    env = await biEnvironment();
    sbn = await env.product('SBN Simulasi', 'SBN');
  });
  afterAll(() => env.stack.stop());

  const prepared = async () => {
    const created = await env.post('/v1/series', env.sessions.operator, { productId: sbn.id, terms: sbnTerms });
    expect(created.json()).toMatchObject({ seriesCode: expect.stringMatching(/^SBN-SIM-\d{3}$/), terms: { denomination: '1000000' } });
    await env.post(`/v1/series/${created.json().id}/submit`, env.sessions.operator);
    return created.json().id as string;
  };

  it('needs the Issuer Representative after the BI Approver, and pins nothing before', async () => {
    const id = await prepared();

    expect((await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.issuer)).statusCode).toBe(409);
    const checked = await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
    expect(checked.json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL', inForce: null });
    expect(env.swarm.size).toBe(0);
    expect((await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.approver)).statusCode).toBe(403);

    const approved = await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.issuer);

    expect(approved.json()).toMatchObject({ status: 'APPROVED', inForce: { termsVersion: 1 } });
    const { bdtCid, termsManifestCid } = approved.json().inForce;
    expect(decode(env.swarm.get(bdtCid)!)).toContain('<PartyName>Republic of Indonesia (simulated issuance)</PartyName>');
    expect(JSON.parse(decode(env.swarm.get(termsManifestCid)!)).extensionTerms).toEqual({
      discountConvention: null,
      couponRounding: 'whole-rupiah-per-beneficiary-half-down',
      recordDateOffsetBusinessDays: 2,
      exCouponConvention: 'record-date-checkpoint',
      ledgerScale: 4,
      tokenSymbol: 'SBNSIM001',
    });
  });

  it('may be rejected by the Issuer Representative', async () => {
    const id = await prepared();
    await env.post(`/v1/series/${id}/approve`, env.sessions.approver);

    expect((await env.post(`/v1/series/${id}/reject`, env.sessions.issuer)).json()).toMatchObject({ status: 'REJECTED' });
  });

  it('takes an allowed change of terms into force only with the Issuer Representative, who never prepares one', async () => {
    const id = await prepared();
    await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
    await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.issuer);
    const amended = { ...sbnTerms, name: 'SBN Simulasi 001 (amended)' };

    expect((await env.post(`/v1/series/${id}/terms`, env.sessions.issuer, { terms: amended })).statusCode).toBe(403);
    await env.post(`/v1/series/${id}/terms`, env.sessions.operator, { terms: amended });
    await env.post(`/v1/series/${id}/submit`, env.sessions.operator);
    const checked = await env.post(`/v1/series/${id}/approve`, env.sessions.approver);
    expect(checked.json()).toMatchObject({ status: 'PENDING_ISSUER_APPROVAL', termsVersion: 2, inForce: { termsVersion: 1 } });

    const approved = await env.post(`/v1/series/${id}/issuer-approve`, env.sessions.issuer);

    expect(approved.json()).toMatchObject({ status: 'APPROVED', inForce: { termsVersion: 2 } });
  });

  it('refuses SBN terms without a coupon', async () => {
    const noCoupon = { ...sbnTerms, couponRate: undefined };
    expect((await env.post('/v1/series', env.sessions.operator, { productId: sbn.id, terms: noCoupon })).statusCode).toBe(422);
  });
});

describe("a bank checks a Series' terms against the registry from its own IPFS node (AC-N02.1)", () => {
  let env: Awaited<ReturnType<typeof biEnvironment>>;
  let bank: Stack;
  let viewer: Session;
  let approved: { seriesCode: string; inForce: { bdtCid: string; termsManifestCid: string } };
  const bankSwarm = new Map<string, Uint8Array>();
  beforeAll(async () => {
    env = await biEnvironment();
    const srbi = await env.product('SRBI', 'SRBI');
    const { id } = (await env.post('/v1/series', env.sessions.operator, { productId: srbi.id, terms: srbiTerms })).json();
    await env.post(`/v1/series/${id}/submit`, env.sessions.operator);
    approved = (await env.post(`/v1/series/${id}/approve`, env.sessions.approver)).json();
    // The bank's own node: what BI pinned reached it through the private swarm.
    for (const cid of [approved.inForce.bdtCid, approved.inForce.termsManifestCid]) bankSwarm.set(cid, env.swarm.get(cid)!);
    bank = await startStack(
      'bank',
      { paladin: scriptedPaladin({ node: 'bri', blockHeight: 1 }, env.ledger), ipfs: scriptedIpfs(bankSwarm) },
      { assetRegistryAddress: env.registry, registryPollMs: 20 },
    );
    viewer = await bank.signIn('bank.viewer');
  });
  afterAll(async () => {
    await bank.stop();
    await env.stack.stop();
  });

  /** Registers an instance on the registry (as the deployment saga, #91, will) and waits until the bank discovers it. */
  const registered = async (instanceId: string, termsVersion: string, seriesCode = approved.seriesCode) => {
    await env.paladin.registerInstance(`register/${instanceId}`, env.registry, 'bi.asset.registrar', instanceId, {
      seriesCode,
      assetType: 'SRBI',
      isin: '',
      termsVersion,
      termsManifestCid: approved.inForce.termsManifestCid,
      moduleVersion: 'cashflow-module/1.0.0',
      noto: `0x${'1'.repeat(40)}`,
      group: `0x${'2'.repeat(40)}`,
      hook: `0x${'3'.repeat(40)}`,
    });
    for (let i = 0; i < 200; i++) {
      const res = await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${instanceId}/terms`, cookies: viewer.cookies });
      if (res.statusCode !== 404) return res;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('the bank never discovered the instance');
  };

  it('fetches the manifest and BDT document by the registry CID, validates the document against the XSDs and matches the registry', async () => {
    const res = await registered(keccak256(toUtf8Bytes('instance-1')), '1');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      seriesCode: approved.seriesCode,
      termsVersion: '1',
      termsManifestCid: approved.inForce.termsManifestCid,
      bdtCid: approved.inForce.bdtCid,
      verified: true,
      problems: [],
    });
    expect(res.json().bdt).toContain(`<SecurityShortName>${approved.seriesCode}</SecurityShortName>`);
  });

  it('reports a manifest that does not match the registry entry', async () => {
    const res = await registered(keccak256(toUtf8Bytes('instance-2')), '2', 'SRBI-999');

    expect(res.json()).toMatchObject({ verified: false });
    expect(res.json().problems).toEqual([expect.stringMatching(/Series code/), expect.stringMatching(/terms version/)]);
  });

  it('refuses a BDT document whose bytes do not match its CID', async () => {
    const instanceId = keccak256(toUtf8Bytes('instance-1'));
    const genuine = bankSwarm.get(approved.inForce.bdtCid)!;
    bankSwarm.set(approved.inForce.bdtCid, new TextEncoder().encode('<Document/>'));
    try {
      const res = await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${instanceId}/terms`, cookies: viewer.cookies });
      expect(res.statusCode).toBe(502);
    } finally {
      bankSwarm.set(approved.inForce.bdtCid, genuine);
    }
  });
});
