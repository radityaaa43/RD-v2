// Supervisory visibility (#107, spec §8.2, §8.4, FR-15): BI sees every Noto state and movement as notary; only the BI
// Supervisor reads that view, and auth.ts audits each read. Read from canonical state on BI's own node, never a read model.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { requiredWallets, type OrganizationConfig } from './config.ts';
import type { PaladinAdapter } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';

/** A ledger address and, when it is a known Wallet of an Organization, which one; a per-atom identity stays an address. */
interface Party {
  owner: string;
  organizationId: string | null;
  wallet: string | null;
}

const partySchema = {
  type: 'object',
  required: ['owner', 'organizationId', 'wallet'],
  properties: { owner: { type: 'string' }, organizationId: { type: ['string', 'null'] }, wallet: { type: ['string', 'null'] } },
} as const;
const amount = { type: 'string', description: 'Raw ledger units, decimal string' } as const;

const ledgerSchema = {
  type: 'object',
  required: ['instances', 'movements'],
  properties: {
    instances: {
      type: 'array',
      items: {
        type: 'object',
        required: ['instanceId', 'seriesCode', 'noto', 'status', 'total', 'holdings'],
        properties: {
          instanceId: { type: 'string' },
          seriesCode: { type: 'string' },
          noto: { type: 'string' },
          status: { type: 'string' },
          total: amount,
          holdings: {
            type: 'array',
            description: 'Every owner of a confirmed unspent state, locked included, largest first',
            items: { type: 'object', required: [...partySchema.required, 'amount'], properties: { ...partySchema.properties, amount } },
          },
        },
      },
    },
    movements: {
      type: 'array',
      description: 'Every Noto Transfer event (mint, transfer, burn) in a confirmed block, newest first',
      items: {
        type: 'object',
        required: ['seriesCode', 'transactionHash', 'blockNumber', 'kind', 'from', 'to', 'amount'],
        properties: {
          seriesCode: { type: 'string' },
          transactionHash: { type: 'string' },
          blockNumber: { type: 'integer' },
          kind: { type: 'string', enum: ['mint', 'transfer', 'burn'] },
          from: { anyOf: [partySchema, { type: 'null' }], description: 'Owner of the spent states; null for a mint or when BI holds none of them' },
          to: { anyOf: [partySchema, { type: 'null' }], description: 'First new owner other than the sender; null for a burn' },
          amount: { ...amount, description: 'What reached `to`; for a burn, what left the sender' },
        },
      },
    },
  },
} as const;

/** The known Wallets by ledger address: BI's own and each bank's, as `<bank>.<function>@<bank>` on its node. */
export async function walletsByAddress(paladin: PaladinAdapter, organization: OrganizationConfig, peers?: PeerDirectory) {
  const named = [
    ...organization.wallets.map((w) => ({ organizationId: organization.id, wallet: w.id, signingIdentity: w.signingIdentity })),
    ...(peers?.organizationIds() ?? [])
      .filter((id) => id !== organization.id)
      .flatMap((id) => requiredWallets.bank.map((fn) => ({ organizationId: id, wallet: `${id}.${fn}`, signingIdentity: `${id}.${fn}@${id}` }))),
  ];
  const resolved = await Promise.all(
    named.map(async (w) => {
      try {
        return [(await paladin.resolveSigningIdentity(w.signingIdentity)).toLowerCase(), w] as const;
      } catch {
        // A bank node that cannot be reached leaves its Wallets shown by address: the supervisory view itself still reads.
        return null;
      }
    }),
  );
  return new Map(resolved.filter((r) => r !== null));
}

/** BI only: the BI Supervisor's view of every holding and movement of every Asset Instance. */
export async function supervisionRoutes(
  app: FastifyInstance,
  { pool, paladin, organization, peers }: { pool: pg.Pool; paladin?: PaladinAdapter; organization: OrganizationConfig; peers?: PeerDirectory },
) {
  if (organization.role !== 'bi') return;

  app.get(
    '/v1/supervision/ledger',
    {
      config: { access: ['bi.supervisor'] },
      schema: {
        summary: 'Every holding and movement of every Asset Instance, from the Noto states BI holds as notary (supervisory access, audited)',
        response: { 200: ledgerSchema, ...errors, 503: problemResponse },
      },
    },
    // ponytail: the whole ledger in one read, as far as notoTransfers reads (1000 events); page it when a sandbox outgrows that.
    async () => {
      if (!paladin) throw new Problem(503, 'paladin-unconfigured', 'This Organization has no Paladin node configured');
      const { rows } = await pool.query<{ instance_id: string; series_code: string; noto_address: string; status: string; registered_block: string | null }>(
        `SELECT instance_id, series_code, noto_address, status, registered_block FROM registry_instance ORDER BY discovered_at, instance_id`,
      );
      const wallets = await walletsByAddress(paladin, organization, peers);
      const party = (owner: string): Party => {
        const w = wallets.get(owner.toLowerCase());
        return { owner, organizationId: w?.organizationId ?? null, wallet: w?.wallet ?? null };
      };

      const instances = [];
      const movements = [];
      for (const r of rows) {
        const supply = await paladin.notoSupply(r.noto_address);
        const holdings = Object.entries(supply.balances)
          .sort(([, a], [, b]) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0))
          .map(([owner, held]) => ({ ...party(owner), amount: held }));
        instances.push({ instanceId: r.instance_id, seriesCode: r.series_code, noto: r.noto_address, status: r.status, total: supply.total, holdings });

        const events = await paladin.notoTransfers(r.noto_address, Number(r.registered_block ?? 0));
        const states = new Map((await paladin.notoStates(r.noto_address, events.flatMap((e) => [...e.inputs, ...e.outputs]))).map((s) => [s.id, s]));
        for (const e of events) {
          const spent = e.inputs.flatMap((id) => states.get(id) ?? []);
          const made = e.outputs.flatMap((id) => states.get(id) ?? []);
          const sender = spent[0]?.owner ?? null;
          const recipient = made.find((s) => s.owner !== sender)?.owner ?? null;
          const sum = (list: { amount: string }[]) => list.reduce((total, s) => total + BigInt(s.amount), 0n);
          movements.push({
            seriesCode: r.series_code,
            transactionHash: e.transactionHash,
            blockNumber: e.blockNumber,
            logIndex: e.logIndex,
            kind: e.inputs.length === 0 ? 'mint' : e.outputs.length === 0 ? 'burn' : 'transfer',
            from: sender ? party(sender) : null,
            to: recipient ? party(recipient) : null,
            amount: String(recipient ? sum(made.filter((s) => s.owner === recipient)) : sum(spent) - sum(made)),
          });
        }
      }
      movements.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);
      return { instances, movements };
    },
  );
}
