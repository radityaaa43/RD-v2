// S4 (#111, spec §11.2, §8.7): every backend of the local four-Organization deployment detects a Noto implementation change
// and the Asset Instance becomes COMPROMISED (T12-B). A throwaway SRBI Series is deployed through BI's saga; a contract
// deployed into its active hook group from a Signing Identity on BI's node (inside BI's trust boundary, RR-05, RR-08) then
// upgrades its Noto through the group, which is its notary, and points the ERC-1967 slot at a third address with no Upgraded
// event for it. Each backend checks the proxy through its own Besu node.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';
import { Interface, type InterfaceAbi } from 'ethers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rdSigningIdentities } from '../src/instances.ts';
import { hostNodes, instructed, minutes, nodeOf, psql, runId, until, users, type User, type Users, fourOrganizations } from './api.ts';
import { cutRoute, restoreRoutes } from './faults.ts';
import { saveEvidence } from './orgs.ts';
import { deployedSeries, ensureCalendar, registryAddress, symbol, type Series } from './setup.ts';

// CommonJS: see src/paladin.ts.
const sdk = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;
const bi = new sdk.default({ url: hostNodes('bi').paladin, onError: () => {} });

/** ABI and creation bytecode of a contract `forge build` wrote to contracts/out. */
const fixture = (file: string, contract: string) => {
  const json = JSON.parse(readFileSync(new URL(`../../../contracts/out/${file}/${contract}.json`, import.meta.url), 'utf8')) as { abi: InterfaceAbi; bytecode: { object: string } };
  return { abi: json.abi, bytecode: json.bytecode.object };
};
type Receipt = { success: boolean; transactionHash: string; contractAddress?: string; domainReceipt?: { receipt?: { contractAddress?: string } } };

describe.skipIf(!fourOrganizations)('T12-B: every backend detects a Noto implementation change and the instance ends COMPROMISED', () => {
  let u: Users;
  let series: Series;
  const seen = async (user: User) => ((await user.get('/v1/asset-registry')).body.items as { instanceId: string; integrityStatus: string; status: string; compromise: Record<string, unknown> | null }[]).find((r) => r.instanceId === series.instance.instanceId);

  beforeAll(async () => {
    u = await users();
    await ensureCalendar(u);
    series = await deployedSeries(u, 'SRBI S4 integrity', symbol('S4I'));
    for (const user of [u.bi.operator, u.bri.viewer, u.mandiri.viewer, u.bca.viewer]) {
      await until(() => seen(user), (r) => r?.integrityStatus === 'CLEAN', minutes(3));
    }
  }, minutes(30));
  afterAll(() => restoreRoutes(), minutes(2));

  test('a Noto upgrade through the hook group is seen by BI and all three banks from the slot and bytecode hash; BI suspends the instance at once, and two persons declare it COMPROMISED in the registry', async () => {
    const rogue = fixture('RogueUpgrade.sol', 'RogueNotoImplementation');
    const upgrader = fixture('RogueUpgrade.sol', 'RogueUpgrader');
    const sendPublic = async (data: Record<string, unknown>) => {
      const id = await bi.ptx.sendTransaction({ type: sdk.TransactionType.PUBLIC, from: `${runId}.rogue`, function: '', abi: rogue.abi as never, bytecode: rogue.bytecode, data });
      return (await bi.pollForReceipt(id, minutes(2), true)) as Receipt;
    };
    const rogueImplementation = (await sendPublic({})).contractAddress!.toLowerCase();
    // BI's notice to the banks waits in its outbox: each bank's backend must find the change by its own check, on its own node.
    const reopen = [await cutRoute('bi', 'bri'), await cutRoute('bi', 'mandiri'), await cutRoute('bi', 'bca')];
    const registry = await registryAddress();
    // The slot ends up at a third address, written with no Upgraded event for it: only the slot tells.
    const slotTarget = registry;
    const group = series.instance.steps.find((s) => s.step === 'create-hook-group')!.verification.groupId!;
    const deployId = await bi.pgroup.sendTransaction({ domain: 'pente', group, from: rdSigningIdentities.deployment, bytecode: upgrader.bytecode, function: { type: 'constructor', inputs: [] }, input: {} } as never);
    const inGroup = ((await bi.pollForReceipt(deployId, minutes(2), true)) as Receipt).domainReceipt!.receipt!.contractAddress!;
    const upgrade = (upgrader.abi as { type: string; name?: string }[]).find((e) => e.type === 'function' && e.name === 'upgrade');
    const upgradeId = await bi.pgroup.sendTransaction({
      domain: 'pente',
      group,
      from: rdSigningIdentities.deployment,
      to: inGroup,
      function: upgrade,
      input: { noto: series.instance.noto, implementation: rogueImplementation, data: new Interface(rogue.abi).encodeFunctionData('pointTo', [slotTarget]) },
    } as never);
    const upgraded = (await bi.pollForReceipt(upgradeId, minutes(2), true)) as Receipt;
    expect(upgraded.success).toBe(true);

    const views: Record<string, unknown> = {};
    for (const user of [u.bi.operator, u.bri.viewer, u.mandiri.viewer, u.bca.viewer]) {
      const view = await until(() => seen(user), (r) => r?.integrityStatus === 'COMPROMISED' && (user.org !== 'bi' || !!r.compromise?.suspended), minutes(5));
      expect(view!.compromise, user.org).toMatchObject({ source: 'integrity-check', implementation: slotTarget, upgrades: [{ implementation: rogueImplementation }] });
      expect((view!.compromise as { reasons: string[] }).reasons, user.org).toEqual(expect.arrayContaining(['implementation-changed', 'bytecode-changed']));
      views[user.org] = view;
    }
    expect((await u.bi.operator.get(`/v1/asset-instances/${series.instance.id}`)).body.status).toBe('COMPROMISED');
    // Suspended, which BI may undo. COMPROMISED is for good: a BI Operator declares it and a BI Approver checks it.
    expect(await nodeOf('bi').registryEntry(registry, series.instance.instanceId)).toMatchObject({ status: 'ACTIVE', metadata: { suspended: true } });
    await instructed(u.bi.operator, u.bi.approver, 'instance.declare-compromised', { instanceId: series.instance.instanceId });
    await until(async () => (await nodeOf('bi').registryEntry(registry, series.instance.instanceId)).status, (status) => status === 'COMPROMISED', minutes(3));
    // BI's notice reaches every bank once the routes reopen; it changes nothing a bank already found.
    const notices = await psql('bi', `SELECT string_agg(recipient_organization_id, ',' ORDER BY recipient_organization_id) FROM outbox_message WHERE message_type = 'instance.compromised' AND lower(correlation_id) = lower('instance.compromised.${series.instance.instanceId}')`);
    expect(notices).toBe('bca,bri,mandiri');
    for (const r of reopen) await r();
    await until(() => psql('bi', `SELECT count(*) FROM outbox_message WHERE message_type = 'instance.compromised' AND lower(correlation_id) = lower('instance.compromised.${series.instance.instanceId}') AND delivered_at IS NOT NULL`), (n) => n === '3', minutes(3));
    for (const user of [u.bri.viewer, u.mandiri.viewer, u.bca.viewer]) expect((await seen(user))!.compromise).toMatchObject({ source: 'integrity-check' });
    // Each bank's backend now refuses new business on it.
    const refused = await u.bri.operator.post('/v1/instructions', {
      operation: 'trade.proposal',
      payload: { buyer: 'mandiri', seriesCode: series.instance.seriesCode, settlementMode: 'FOP', nominal: '1000000000', settlementDate: '2027-01-08', deadline: new Date(Date.now() + minutes(30)).toISOString() },
    });
    expect(refused.status).toBe(409);
    saveEvidence('111-t12b', { series: series.instance, upgradeTransaction: upgraded.transactionHash, rogueImplementation, slotTarget, views, refused: refused.body });
  }, minutes(15));
});
