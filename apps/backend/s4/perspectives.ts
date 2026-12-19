// The five perspectives of spec §11.1 (5) and §8.2 (AC-PRIV), for one use case run on the S4 deployment: sending bank,
// receiving bank, BI as notary, the non-party bank and a Besu observer. A use case is named by its Notos and the block
// range it ran in; BI's notary node gives every Noto event of that range and the states they name, and each perspective is
// then read from its own Organization's node, backend and database, never from another's.
import { expect } from 'vitest';
import { psql, besu, nodeOf, type User } from './api.ts';
import type { HookGroup } from '../src/paladin.ts';
import type { Org } from './orgs.ts';

export interface UseCase {
  name: string;
  /** Every Noto the use case moved coins on. */
  notos: string[];
  /** The Besu blocks it ran in (inclusive). */
  fromBlock: number;
  toBlock: number;
  /** The banks that are parties; BI is always the notary. */
  parties: Exclude<Org, 'bi'>[];
  /** Pairs of parties that are not each other's counterparty (two Awards of one Auction): neither holds the other's states. */
  strangers?: [Org, Org][];
  /** What must stay confidential from non-parties: raw amounts and Wallet ids (spec §8.2 R1). */
  amounts: bigint[];
  wallets: string[];
  /** Public transactions of the use case that move no coin (an atom's deployment, delegation, execution...). */
  transactions?: string[];
  /** The hook groups of the use case's Asset Instances: BI-only, so no bank node can read them. */
  groups: { group: HookGroup; hook: string }[];
  /** Business references a non-party must never see: in its application API, its messages and its database. */
  references: string[];
  /** The non-party bank's reads of its application API that must hold none of the references. */
  nonPartyReads: string[];
}

/** The ledger address of each Wallet id, resolved on its own Organization's node. */
async function addressesOf(wallets: string[]) {
  return Object.fromEntries(await Promise.all(wallets.map(async (w) => [w, (await nodeOf(w.split('.')[0] as Org).resolveSigningIdentity(w)).toLowerCase()] as const)));
}

const utf8Hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const word = (n: bigint) => n.toString(16).padStart(64, '0');

/** Every 32-byte word of calldata after the selector, and of event data and topics. */
function words(hex: string, offset: number) {
  const body = hex.replace(/^0x/, '').slice(offset);
  const out: string[] = [];
  for (let i = 0; i + 64 <= body.length; i += 64) out.push(body.slice(i, i + 64));
  return out;
}

/**
 * Checks the use case from all five perspectives and returns its evidence. `nonParty` is the non-party bank's Viewer; the
 * parties' and BI's views are read from their nodes.
 */
export async function checkFivePerspectives(useCase: UseCase, nonParty: User) {
  const outsider = nonParty.org as Exclude<Org, 'bi'>;
  expect(useCase.parties).not.toContain(outsider);
  const holders = await addressesOf(useCase.wallets);
  const byAddress = Object.fromEntries(Object.entries(holders).map(([w, a]) => [a, w]));

  // BI as notary: every coin event of the range and every state it names.
  const histories = await Promise.all(useCase.notos.map(async (noto) => ({ noto, bi: await nodeOf('bi').notoHistory(noto, useCase.toBlock) })));
  const events = histories.flatMap(({ noto, bi }) => bi.events.filter((e) => e.blockNumber >= useCase.fromBlock).map((e) => ({ noto, ...e })));
  expect(events.length, `${useCase.name}: no Noto event in blocks ${useCase.fromBlock}..${useCase.toBlock}`).toBeGreaterThan(0);
  const named = new Map<string, { noto: string; owner: string; amount: string }>();
  /** States the range made. An input may come from an earlier transaction in which a stranger of this use case was a party. */
  const created = new Set(events.flatMap((e) => [...e.outputs, ...e.lockedOutputs]));
  for (const { noto, bi } of histories) {
    for (const e of events.filter((x) => x.noto === noto)) {
      for (const id of [...e.inputs, ...e.outputs, ...e.lockedOutputs]) {
        const state = bi.states[id];
        // BI's node holds every state of the token: it is the notary.
        expect(state, `${useCase.name}: BI's notary node lacks state ${id}`).toBeDefined();
        named.set(id, { noto, ...state! });
      }
    }
  }

  // Noto state distribution per node: BI holds all; each party holds what it owns and only states of its own transactions;
  // the non-party bank holds none.
  const held: Record<string, string[]> = {};
  for (const org of [...useCase.parties, outsider]) {
    const ids: string[] = [];
    for (const noto of useCase.notos) {
      const history = await nodeOf(org).notoHistory(noto, useCase.toBlock);
      ids.push(...[...named.keys()].filter((id) => named.get(id)!.noto === noto && history.states[id]));
    }
    held[org] = ids;
  }
  expect(held[outsider], `${useCase.name}: the non-party bank holds states`).toEqual([]);
  for (const party of useCase.parties) {
    const own = [...named].filter(([, s]) => byAddress[s.owner]?.startsWith(`${party}.`)).map(([id]) => id);
    expect(held[party], `${useCase.name}: ${party} lacks its own states`).toEqual(expect.arrayContaining(own));
    // Whatever else it holds belongs to a party of this use case (its counterparty or BI), never to anyone else.
    for (const id of held[party]!) expect(byAddress[named.get(id)!.owner], `${useCase.name}: ${party} holds ${id} of a non-party`).toBeDefined();
  }
  for (const [a, b] of useCase.strangers ?? []) {
    for (const [holder, owner] of [[a, b], [b, a]] as const) {
      const foreign = held[holder]!.filter((id) => created.has(id) && byAddress[named.get(id)!.owner]?.startsWith(`${owner}.`));
      expect(foreign, `${useCase.name}: ${holder} holds ${owner}'s states`).toEqual([]);
    }
  }
  for (const noto of useCase.notos) expect(await nodeOf(outsider).notoSupply(noto)).toEqual({ total: '0', balances: {} });

  // Besu observer: calldata, events and transaction metadata of every transaction of the use case hold no amount, no holder
  // address and no Wallet id (spec §8.2 R1). Read through the non-party bank's own Besu node.
  const hashes = [...new Set([...events.map((e) => e.transactionHash), ...(useCase.transactions ?? [])])];
  const leaks: string[] = [];
  const forbiddenWords = new Map(useCase.amounts.map((a) => [word(a), `amount ${a}`]));
  const forbiddenText = [
    ...Object.entries(holders).map(([w, a]) => [a.slice(2), `address of ${w}`]),
    ...useCase.wallets.map((w) => [utf8Hex(w), `Wallet id ${w}`]),
    ...useCase.amounts.map((a) => [utf8Hex(a.toString()), `amount ${a} as text`]),
  ];
  for (const hash of hashes) {
    const tx = await besu<{ from: string; to: string | null; input: string }>('eth_getTransactionByHash', [hash], outsider);
    const receipt = await besu<{ logs: { address: string; topics: string[]; data: string }[] }>('eth_getTransactionReceipt', [hash], outsider);
    const blob = [tx.from, tx.to ?? '', tx.input, ...receipt.logs.flatMap((l) => [l.address, ...l.topics, l.data])].join(' ').toLowerCase();
    for (const [needle, what] of forbiddenText) if (blob.includes(needle!)) leaks.push(`${hash}: ${what}`);
    const ws = [...words(tx.input, 8), ...receipt.logs.flatMap((l) => [...l.topics.flatMap((t) => words(t, 0)), ...words(l.data, 0)])];
    for (const w of ws) if (forbiddenWords.has(w)) leaks.push(`${hash}: ${forbiddenWords.get(w)}`);
  }
  expect(leaks, `${useCase.name}: what a Besu observer reads`).toEqual([]);

  // Pente: no bank's node can read a hook group's private state; BI's can (BI-only groups, spec §8.1).
  for (const { group, hook } of useCase.groups) {
    await expect(nodeOf('bi').hookMirror(group, hook, [])).resolves.toBeDefined();
    for (const org of [...useCase.parties, outsider]) await expect(nodeOf(org).hookMirror(group, hook, []), `${org} reads ${group.address}`).rejects.toThrow();
  }
  // Application API, Business Messages and database of the non-party bank: none of the use case's references.
  const reads = await Promise.all(useCase.nonPartyReads.map(async (path) => ({ path, reply: await nonParty.get(path) })));
  for (const { path, reply } of reads) {
    const text = JSON.stringify(reply.body);
    for (const ref of [...useCase.references, ...hashes]) expect(text, `${outsider} ${path} shows ${ref}`).not.toContain(ref);
  }
  const dump = await psql(
    outsider,
    "SELECT coalesce(string_agg(envelope::text, ' '), '') FROM inbox_message WHERE accepted_at > now() - interval '1 day'",
  );
  for (const ref of useCase.references) expect(dump, `${outsider} received a Business Message naming ${ref}`).not.toContain(ref);

  return {
    useCase: useCase.name,
    blocks: [useCase.fromBlock, useCase.toBlock],
    transactions: hashes,
    states: Object.fromEntries([...named].map(([id, s]) => [id, { owner: byAddress[s.owner] ?? s.owner, amount: s.amount }])),
    heldBy: { bi: [...named.keys()], ...held },
    besuObserver: { node: outsider, checked: hashes.length, leaks },
    nonPartyReads: reads.map((r) => ({ path: r.path, status: r.reply.status })),
  };
}

export const head = async () => Number(await besu<string>('eth_blockNumber', [], 'bi'));
