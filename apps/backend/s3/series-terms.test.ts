// S3 (spec §11.2): a Series' terms through BI's backend onto the devnet's private IPFS swarm, and a Bank
// Viewer/Auditor checking them against AssetRegistry from its own Organization's IPFS node (AC-N02.1 at S3, AC-02.3).
// The DFABI deployment saga (#91) is not here yet: the test registers the instance itself, as the saga will, on its
// own AssetRegistry so runs never meet.
import { randomBytes, hexlify } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { validateBdt } from '../src/bdt.ts';
import { rdSigningIdentities } from '../src/instances.ts';
import { fetchVerified, ipfsAdapter } from '../src/ipfs.ts';
import { paladinAdapter } from '../src/paladin.ts';
import { startStack } from '../test/stack.ts';
import { deployContracts, type LedgerContracts, nodeOf, runId as run, saveEvidence } from './devnet.ts';

const bi = nodeOf('bi');
const bri = nodeOf('bri');
const minutes = (n: number) => n * 60_000;

describe("a Series' terms on the devnet", () => {
  const biPaladin = paladinAdapter(bi.paladinUrl);
  let contracts: LedgerContracts;
  let registry: string;
  let biStack: Awaited<ReturnType<typeof startStack>>;

  beforeAll(async () => {
    contracts = await deployContracts('series-terms');
    registry = contracts.assetRegistryAddress;
    biStack = await startStack('bi', { paladin: biPaladin, ipfs: ipfsAdapter(bi.ipfsUrl) }, contracts);
  }, minutes(3));
  afterAll(() => biStack?.stop());

  test('a Bank Viewer/Auditor fetches an approved Series by its registry CID from its own IPFS node and finds it matches (AC-N02.1)', async () => {
    const [operator, approver] = [await biStack.signIn('bi.operator'), await biStack.signIn('bi.approver')];
    const post = (url: string, session: typeof operator, payload?: object) => biStack.app.inject({ method: 'POST', url, ...session, payload });
    const product = (await post('/v1/products', operator, { name: `SRBI ${run}`, preset: 'SRBI', contractModule: 'cashflow-module/1.0.0' })).json();
    await post(`/v1/products/${product.id}/approve`, approver);
    const terms = { name: `SRBI ${run}`, tokenSymbol: 'SRBIS3', issueDate: '2027-01-08', maturityDate: '2027-07-09' };
    const { id } = (await post('/v1/series', operator, { productId: product.id, terms })).json();
    await post(`/v1/series/${id}/submit`, operator);
    const approved = (await post(`/v1/series/${id}/approve`, approver)).json();
    expect(approved).toMatchObject({ status: 'APPROVED' });
    const { bdtCid, termsManifestCid } = approved.inForce;

    const instanceId = hexlify(randomBytes(32));
    await biPaladin.registerInstance(`${run}/series-terms-register`, registry, rdSigningIdentities.registrar, instanceId, {
      seriesCode: approved.seriesCode,
      assetType: 'DFABI',
      isin: '',
      termsVersion: '1',
      termsManifestCid,
      moduleVersion: 'cashflow-module/1.0.0',
      noto: hexlify(randomBytes(20)),
      group: hexlify(randomBytes(20)),
      hook: hexlify(randomBytes(20)),
    });

    const bank = await startStack(
      'bank',
      { paladin: paladinAdapter(bri.paladinUrl), ipfs: ipfsAdapter(bri.ipfsUrl) },
      { ...contracts, registryPollMs: 2000 },
    );
    try {
      const viewer = await bank.signIn('bank.viewer');
      let res;
      for (const deadline = Date.now() + minutes(2); ; ) {
        res = await bank.app.inject({ method: 'GET', url: `/v1/asset-registry/${instanceId}/terms`, cookies: viewer.cookies });
        if (res.statusCode !== 404 || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 1000));
      }

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ seriesCode: approved.seriesCode, termsVersion: '1', termsManifestCid, bdtCid, verified: true, problems: [] });
      // Independently of the backend: the bank's node serves exactly the bytes BI pinned, and they pass the XSDs.
      const bdt = new TextDecoder().decode(await fetchVerified(ipfsAdapter(bri.ipfsUrl), bdtCid));
      expect(await validateBdt(bdt)).toEqual([]);
      saveEvidence('series-terms', { instanceId, registry, seriesCode: approved.seriesCode, bdtCid, termsManifestCid, check: res.json() });
    } finally {
      await bank.stop();
    }
  }, minutes(6));
});
