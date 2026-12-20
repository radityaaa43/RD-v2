// Maturity and Redemption (spec §5.10, §4.6, FR-11, ADR-0026): one Redemption Event per Series, funded once, then one atom
// per holder.
//
// - Redemption Event (BI): a BI Operator takes the Checkpoint snapshot at the Series' trading cutoff (record-snapshot.ts),
//   which gives each holder bank's Redemption Entitlement: its Nominal, paid at face. A BI Approver approves (never its
//   maker); an SBN Series also needs the Issuer Representative's approval. The DFABI hook then moves to TRADING_CLOSED and
//   `bi.coupon.servicer` registers the list in the Series' module, which sets every listed unit aside. Funding runs once:
//   Mock RTGS debits the Issuer's simulated account (the Government's RKUN for SBN, BI Monetary Operations for SRBI) to BI's
//   RD technical account, the RD hook registers the event's funding reference, and `bi.rd.minter` mints the total to
//   `bi.rd.treasury` once, where the hook reserves it for the event. The same list gives one Payment Authorization per
//   Entitlement, and each bank is sent its own Entitlement (FUNDED). At Maturity the DFABI hook moves to MATURED. The
//   registry mirrors both statuses (#102). The event is SETTLED once every holder is paid.
// - Redemption (per holder, a `dfabi.redemption` Settlement Attempt on BI): the bank does nothing. From Maturity BI locks
//   the principal in the Treasury Wallet for the bank's RD Settlement Wallet, naming the Payment Authorization (the RD hook
//   moves it AUTHORIZED → RESERVED), creates the REDEMPTION atom, which holds that payment only and which only the Series'
//   hook group may execute, and hands the lock to it (DELEGATING). `bi.dfabi.redemption` then burns the holding
//   (EXECUTING): the hook allows the burn only with the atom that pays for it, and executes that atom in the same Besu
//   transaction. The atom final is LEDGER_SETTLED; SETTLED once the RD outputs are confirmed and the hook's callback
//   consumed the authorization. BI then tells the bank, which checks the payment on its own node (redemption.paid).
// - A missed D_redemption ends one attempt, never the obligation: the Recovery Engine cancels the atom, which returns the
//   principal to the Treasury Wallet (the RD hook moves the authorization to RELEASED), and BI starts a new attempt.
import { randomBytes } from 'node:crypto';
import { AbiCoder, id as keccakText, keccak256 } from 'ethers';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { atomSigningIdentity, verifyAtom } from './atoms.ts';
import { audit, refuse } from './audit.ts';
import type { BesuAdapter } from './besu.ts';
import type { Envelope } from './business-message.ts';
import { conversionReferenceCommitment, entitlementBatchCommitment, paymentKey } from './commitments.ts';
import { biOrganizationId, type OrganizationConfig } from './config.ts';
import { transaction } from './db.ts';
import { dfabiSigningIdentities, rdInstance, rdSigningIdentities } from './instances.ts';
import { ledgerWrite, unlessPending } from './ledger-writes.ts';
import { assertMayDecide } from './decisions.ts';
import { enqueueMessage } from './messaging.ts';
import { reserveMint } from './mint-room.ts';
import { book } from './giro.ts';
import type { MockRtgsAdapter } from './mock-rtgs.ts';
import { cashflowKinds, par, paymentData, rdKinds, redemptionData, type AuthorizationStatus, type HookGroup, type PaladinAdapter, type PreparedLock } from './paladin.ts';
import type { PeerDirectory } from './peers.ts';
import { errorResponses as errors, Problem, problemResponse } from './problem.ts';
import type { ProductConfiguration } from './products.ts';
import { anyLocked, recordSnapshot, SnapshotRefusal } from './record-snapshot.ts';
import type { Attempt, RecoveryEngine } from './recovery.ts';

export const redemptionEventStatuses = ['SNAPSHOT_FAILED', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED', 'FUNDED', 'SETTLED', 'REJECTED'] as const;
type EventStatus = (typeof redemptionEventStatuses)[number];
export const redemptionStatuses = ['OPEN', 'PREPARING', 'PREPARED', 'DELEGATING', 'EXECUTING', 'LEDGER_SETTLED', 'SETTLED', 'RECOVERY_PENDING'] as const;
type RedemptionStatus = (typeof redemptionStatuses)[number];
/** Before the atom is final: what recovery may still return. */
const recoverable: RedemptionStatus[] = ['PREPARING', 'PREPARED', 'DELEGATING', 'EXECUTING'];

const operationType = 'dfabi.redemption';
const fundingOperation = 'dfabi.redemption-funding';
/** The default D_redemption of one attempt (spec §6.2), as for D_trade. */
const defaultAtomDeadlineMs = 30 * 60_000;
/** How long after Maturity BI executes: Besu's block time and clock skew (ponytail: fixed; read Besu's head if it must be exact). */
const executionMarginSeconds = 15;
/** DFABI.Status in the hook (spec §5.11). */
const dfabiStatus = { TRADING_CLOSED: 3, MATURED: 4 } as const;

type Leg = Omit<PreparedLock, 'receipt'>;

interface EventRow {
  id: string;
  event_id: string;
  instance_id: string;
  series_code: string;
  status: EventStatus;
  issuer_account: string;
  trading_cutoff: string;
  maturity_date: string;
  checkpoint: { blockNumber: number; blockHash: string; timestamp: number } | null;
  holdings: { organizationId: string; owner: string; unlocked: string; locked: string }[] | null;
  total: string | null;
  conversion_reference: string | null;
  funding: { salt?: string; batchSalt?: string; listed?: boolean; rtgs?: object; mint?: { transactionHash: string; blockNumber: number }; matured?: boolean } | null;
  failure: { code: string; message: string } | null;
  maker_id: string | null;
  checker_id: string | null;
  issuer_representative_id: string | null;
  created_at: Date;
  decided_at: Date | null;
}

interface RedemptionRow {
  entitlement_id: string;
  event_id: string;
  reference: string;
  instance_id: string;
  rd_instance: string;
  series_code: string;
  organization_id: string;
  beneficiary: string;
  nominal: string;
  amount: string;
  maturity_date: string;
  status: RedemptionStatus;
  authorization_status: AuthorizationStatus | null;
  history: { status: RedemptionStatus; at: string }[];
  attempt_number: number;
  deadline: Date | null;
  /** BI: the Treasury lock. A bank: the RD outputs BI says it was paid with. */
  rd_lock: (Partial<Leg> & { spendOutputs: string[] }) | null;
  atom: string | null;
  atom_transaction: string | null;
  finality: object | null;
  failure: string | null;
  created_at: Date;
}

const eventColumns = `*, trading_cutoff::text AS trading_cutoff, maturity_date::text AS maturity_date, total::text AS total`;
const columns = `*, nominal::text AS nominal, amount::text AS amount, maturity_date::text AS maturity_date`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
/** The Redemption Event id: one per Asset Instance. */
const eventIdOf = (instanceId: string) => keccakText(`${instanceId}/redemption`);
/** One Redemption Entitlement per holder bank; also its Payment Authorization id in the RD hook. */
const entitlementIdOf = (eventId: string, organizationId: string) => keccakText(`${eventId}/${organizationId}`);
/** The commitment one attempt's atom binds: the Entitlement and the attempt. */
const redemptionCommitment = (entitlementId: string, attemptNumber: number) => keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [entitlementId, attemptNumber]));

/** Moves a Redemption to its next status, recording it in its history; progress clears the last failure. */
async function advance(db: pg.Pool | pg.PoolClient, entitlementId: string, status: RedemptionStatus, set: Record<string, unknown> = {}) {
  const assignments = Object.keys(set).map((column, i) => `, ${column} = $${i + 3}`);
  await db.query(
    `UPDATE redemption SET status = $2, history = history || jsonb_build_array(jsonb_build_object('status', $2::text, 'at', now())),
            failure = NULL, updated_at = now()${assignments.join('')}
      WHERE entitlement_id = $1`,
    [entitlementId, status, ...Object.values(set)],
  );
}

/** redemption.notification on a holder bank: its own Redemption Entitlement, recorded once, as BI signed it. */
export async function receiveRedemptionNotification(db: pg.PoolClient, e: Envelope, m: { organizationId: string }) {
  if (e.senderOrganizationId !== biOrganizationId || m.organizationId === biOrganizationId) {
    console.error(JSON.stringify({ alert: 'redemption-notification-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const n = e.payload as { entitlementId: string; eventId: string; reference: string; instanceId: string; rdInstance: string; seriesCode: string; beneficiary: string; nominal: string; amount: string; maturityDate: number };
  await db.query(
    `INSERT INTO redemption (entitlement_id, event_id, reference, instance_id, rd_instance, series_code, organization_id, beneficiary, nominal, amount, maturity_date, status, history, message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'OPEN', jsonb_build_array(jsonb_build_object('status', 'OPEN', 'at', now())), $12)
     ON CONFLICT (entitlement_id) DO NOTHING`,
    [n.entitlementId, n.eventId, n.reference, n.instanceId.toLowerCase(), n.rdInstance.toLowerCase(), n.seriesCode, m.organizationId, n.beneficiary.toLowerCase(), n.nominal, n.amount, n.maturityDate, e.messageId],
  );
}

/** redemption.paid on the holder bank: what paid its Redemption Entitlement, which its own node must confirm. */
export async function receiveRedemptionPaid(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== biOrganizationId) {
    console.error(JSON.stringify({ alert: 'redemption-paid-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const p = e.payload as { entitlementId: string; atom: string; transactionHash: string; spendOutputs: string[] };
  await db.query(
    `UPDATE redemption SET atom = $2, atom_transaction = $3, rd_lock = $4, updated_at = now() WHERE entitlement_id = $1 AND status = 'OPEN' AND atom IS NULL`,
    [p.entitlementId, p.atom.toLowerCase(), p.transactionHash, { spendOutputs: p.spendOutputs }],
  );
}

interface SeriesRow {
  id: string;
  instance_id: string;
  series_code: string;
  noto_address: string;
  hook_address: string;
  group_address: string;
  group_id: string;
  configuration: ProductConfiguration;
}

/** BI's DFABI Series by Asset Instance (uuid) or ledger instance id, with what a Redemption needs. */
async function biSeries(pool: pg.Pool, by: { id?: string; instanceId?: string }) {
  const { rows } = await pool.query<SeriesRow>(
    `SELECT a.id, a.instance_id, a.series_code, a.noto_address, a.hook_address, a.group_address, g.verification->>'groupId' AS group_id, p.configuration
       FROM asset_instance a
       JOIN deployment_step g ON g.asset_instance_id = a.id AND g.step = 'create-hook-group'
       JOIN series s ON s.id = a.series_id JOIN product p ON p.id = s.product_id
      WHERE a.status = 'ACTIVE' AND ($1::uuid IS NULL OR a.id = $1) AND ($2::text IS NULL OR lower(a.instance_id) = $2)`,
    [by.id ?? null, by.instanceId?.toLowerCase() ?? null],
  );
  const r = rows[0];
  return r && { ...r, instanceId: r.instance_id.toLowerCase(), group: { id: r.group_id, address: r.group_address } satisfies HookGroup, hook: r.hook_address, noto: r.noto_address };
}

export interface MaturityRedemptionsOptions {
  pool: pg.Pool;
  engine: RecoveryEngine;
  organization: OrganizationConfig;
  chainId: number;
  paladin?: PaladinAdapter;
  /** BI only. */
  mockRtgs?: MockRtgsAdapter;
  /** The RestrictedAtomFactory: BI creates the atom with it, and both parties check it deployed the atom. */
  factory?: string;
  /** The settlement guard every atom must call first; both parties check it. */
  guard?: string;
  /** This Organization's Besu node, where a party reads the atom's code before it delegates. */
  besu?: BesuAdapter;
  /** AssetRegistry: BI reads a Series' Maturity there before it executes. */
  registry?: string;
  atomDeadlineMs?: number;
  now?: () => Date;
  /** BI's startup barrier (spec §9.6): the mint and the locks are new operations, held until READY. */
  barrier?: { open(): boolean };
  log: FastifyBaseLogger;
}

/** The `dfabi.redemption` handler of this Organization's Recovery Engine: BI's side or a bank's, by its role. */
export function maturityRedemptions({ pool, engine, organization, chainId, paladin, besu, mockRtgs, factory, guard, registry, atomDeadlineMs = defaultAtomDeadlineMs, now = () => new Date(), barrier, log }: MaturityRedemptionsOptions) {
  const bi = organization.role === 'bi';
  const wallet = (fn: string) => organization.wallets.find((w) => w.function === fn)?.signingIdentity;
  const treasury = wallet('rd.treasury');

  async function wait(r: RedemptionRow, why: string) {
    await pool.query('UPDATE redemption SET failure = $2, updated_at = now() WHERE entitlement_id = $1', [r.entitlement_id, `${r.status}: ${why}`.slice(0, 500)]);
    return false;
  }

  /** The current attempt, or a new one once the last ended: its own per-atom identity and D_redemption. */
  async function attemptFor(r: RedemptionRow, deadline: Date): Promise<Attempt> {
    const last = await engine.find(operationType, r.reference);
    if (last && (last.status === 'PENDING' || last.status === 'UNKNOWN' || last.status === 'SETTLED')) return last;
    const n = (last?.attemptNumber ?? 0) + 1;
    const spec = {
      operationType,
      businessReference: r.reference,
      parties: [r.organization_id, biOrganizationId],
      signingIdentities: [treasury!, atomSigningIdentity(organization.id, `${r.reference}-${n}`)],
      deadline,
      dTradeMs: Math.max(1, deadline.getTime() - now().getTime()),
    };
    return last ? engine.next(spec) : engine.open(spec);
  }
  const atomIdentity = (a: Attempt) => atomSigningIdentity(organization.id, `${a.businessReference}-${a.attemptNumber}`);
  const keyOf = (a: Attempt, step: string) => a.idempotencyKeys[step] ?? `${operationType}/${a.businessReference}/${a.attemptNumber}/${step}`;

  /** Past D_redemption and its grace period: the engine returns what is locked; with nothing locked the attempt just ends. */
  async function recoveryPending(r: RedemptionRow, attempt: Attempt) {
    if (attempt.locks.length || attempt.atom) {
      await advance(pool, r.entitlement_id, 'RECOVERY_PENDING');
      return false;
    }
    await transaction(pool, async (db) => {
      await advance(db, r.entitlement_id, 'OPEN', { atom: null });
      await engine.mark(attempt, 'CANCELLED', null, db);
    });
    return false;
  }

  async function ledgerSettled(r: RedemptionRow, attempt: Attempt, receipt?: { transactionHash: string; blockNumber: number }) {
    const finality = { atom: r.atom, transactionHash: receipt?.transactionHash ?? attempt.transactions.burn?.transactionHash ?? null, blockNumber: receipt?.blockNumber ?? attempt.transactions.burn?.blockNumber ?? null };
    await transaction(pool, async (db) => {
      await advance(db, r.entitlement_id, 'LEDGER_SETTLED', { finality });
      await engine.mark(attempt, 'SETTLED', { atom: r.atom, status: 'EXECUTED' }, db);
    });
    return true;
  }

  // ---- BI: the Redemption Event's funding ----

  async function fund(e: EventRow, paladin: PaladinAdapter, mockRtgs: MockRtgsAdapter) {
    const [series, rd] = [await biSeries(pool, { instanceId: e.instance_id }), await rdInstance(pool)];
    if (!series || !rd) throw new Error('the Series or RD has no active Asset Instance');
    const attempt = await engine.open({ operationType: fundingOperation, businessReference: e.event_id, parties: [biOrganizationId], signingIdentities: [rdSigningIdentities.minter], deadline: new Date(Number(e.maturity_date) * 1000) });
    // The debit is booked once; a step after it that the ledger refused goes again under a new key, the steps done stay done.
    const write = <T>(step: string, send: (key: string) => Promise<T>) => ledgerWrite(pool, `${fundingOperation}/${e.event_id}/${attempt.attemptNumber}/${step}`, unlessPending(paladin, send));
    const reference = e.conversion_reference ?? `RED-${e.id}`;
    const treasuryAddress = (await paladin.resolveSigningIdentity(treasury!)).toLowerCase();
    // One CSPRNG salt per commitment, kept so a retry registers the same commitment (spec §2.8).
    let funding = e.funding ?? {};
    if (!funding.salt || !funding.batchSalt) {
      const salt = () => `0x${randomBytes(32).toString('hex')}`;
      funding = { ...funding, salt: funding.salt ?? salt(), batchSalt: salt() };
      await pool.query('UPDATE redemption_event SET funding = $2 WHERE id = $1', [e.id, funding]);
    }
    const record = keccakText(`redemption-event/${e.id}`);

    // After the trading cutoff only Redemption remains (spec §5.11), mirrored in the registry, which every Organization's
    // backend reflects. Then the list, the same in both hooks: the module sets every listed unit aside.
    await write('trading-closed', (key) => paladin.sendToHook(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setStatus', [dfabiStatus.TRADING_CLOSED, record]));
    if (registry) await write('registry-trading-closed', (key) => paladin.setRegistryStatus(key, registry, dfabiSigningIdentities.registrar, e.instance_id, 'TRADING_CLOSED'));
    const entitlements: { entitlementId: string; organizationId: string; owner: string; beneficiary: string; nominal: string }[] = [];
    for (const h of e.holdings!) {
      const beneficiary = (await paladin.resolveSigningIdentity(`${h.organizationId}.rd.settlement@${h.organizationId}`)).toLowerCase();
      entitlements.push({ entitlementId: entitlementIdOf(e.event_id, h.organizationId), organizationId: h.organizationId, owner: h.owner, beneficiary, nominal: String(BigInt(h.unlocked) + BigInt(h.locked)) });
    }
    entitlements.sort((a, b) => (a.entitlementId < b.entitlementId ? -1 : 1));
    const list = entitlements.map(({ entitlementId, beneficiary, nominal }) => ({ entitlementId, beneficiary, amount: nominal }));
    const batch = entitlementBatchCommitment(chainId, { eventId: e.event_id, entitlements: list, salt: funding.batchSalt! });
    if (!funding.listed) {
      // ponytail: the whole list waits for the last open lock, which its owner's Recovery Engine returns by itself; the
      // module also takes a list without a stuck unit and a later event for it, should one ever stay stuck.
      if (await anyLocked(paladin, series.noto)) throw new Error('units of the Series are still in an open lock; the list waits until it ends');
      await write('list', (key) =>
        paladin.sendToHook(key, series.group, series.hook, dfabiSigningIdentities.couponServicer, 'registerEvent', [
          {
            eventId: e.event_id,
            kind: cashflowKinds.REDEMPTION,
            batchVersion: 1,
            checkpoint: e.checkpoint!.blockNumber,
            due: 0, // at the Series' own Maturity
            termsReference: e.event_id,
            factorAfter: par,
            price: par,
            commitment: batch,
            salt: funding.batchSalt,
          },
          list,
          entitlements.map(({ owner, nominal }) => ({ holder: owner, nominal })),
          record,
        ]),
      );
      funding = { ...funding, listed: true };
      await pool.query('UPDATE redemption_event SET funding = $2 WHERE id = $1', [e.id, funding]);
    }

    if (!e.conversion_reference) {
      // Nothing is debited while the RD hook would refuse the mint: asked again every poll.
      const refusal = await reserveMint(pool, paladin, rd, { organizationId: biOrganizationId, wallet: treasury!, amount: e.total!, perIssuance: false }, (db) =>
        db.query('UPDATE redemption_event SET conversion_reference = $2, failure = NULL WHERE id = $1', [e.id, reference]),
      );
      if (refusal) throw new Error(`not funded yet: ${refusal}`);
    }
    const commitment = conversionReferenceCommitment(chainId, { reference, conversionType: 'REDEMPTION_FUNDING', wallet: treasuryAddress, amount: e.total!, salt: funding.salt! });

    if (!funding.rtgs) {
      funding = { ...funding, rtgs: await book(pool, mockRtgs, { reference, type: 'debit', account: e.issuer_account, amount: e.total! }) };
      await pool.query('UPDATE redemption_event SET funding = $2 WHERE id = $1', [e.id, funding]);
    }
    if (!funding.mint) {
      const confirmationId = (funding.rtgs as { confirmationId: string }).confirmationId;
      await write('register', (key) =>
        // Its own reference kind: reserved for the event, outside the per-issuance limit, never swept (spec §5.10, §5.11).
        paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.conversionRegistrar, 'registerConversionReference', [
          commitment,
          rdKinds.PRINCIPAL,
          treasuryAddress,
          e.total,
          `0x${confirmationId.replaceAll('-', '').padStart(64, '0')}`,
          e.event_id,
        ]),
      );
      if (barrier && !barrier.open()) throw new Error('the funding mint is held by the startup barrier');
      const mint = await write('mint', (key) => paladin.mintNoto(key, rd.noto, rdSigningIdentities.minter, treasury!, e.total!, commitment));
      const final = (await paladin.notoTransfers(rd.noto, mint.blockNumber)).find((t) => t.transactionHash === mint.transactionHash);
      if (!final) throw new Error('the funding mint is not final on this node yet');
      funding = { ...funding, mint: { transactionHash: final.transactionHash, blockNumber: final.blockNumber } };
      await pool.query('UPDATE redemption_event SET funding = $2 WHERE id = $1', [e.id, funding]);
    }

    // The funds reserved for the event: one Payment Authorization per Entitlement of the same list, each usable once.
    await write('authorize', (key) => paladin.sendToHook(key, rd.group, rd.hook, rdSigningIdentities.couponServicer, 'authorize', [e.event_id, funding.batchSalt, batch, list]));

    const reference_ = `RED-${e.instance_id.slice(2, 10)}`;
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`UPDATE redemption_event SET status = 'FUNDED' WHERE id = $1 AND status = 'APPROVED'`, [e.id]);
      if (!rowCount) return;
      for (const x of entitlements) {
        const row = { reference: `${reference_}-${x.organizationId}`, beneficiary: x.beneficiary };
        await db.query(
          `INSERT INTO redemption (entitlement_id, event_id, reference, instance_id, rd_instance, series_code, organization_id, beneficiary, nominal, amount, maturity_date, status, authorization_status, history)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, 'OPEN', 'AUTHORIZED', jsonb_build_array(jsonb_build_object('status', 'OPEN', 'at', now())))`,
          [x.entitlementId, e.event_id, row.reference, e.instance_id, rd.instanceId.toLowerCase(), e.series_code, x.organizationId, row.beneficiary, x.nominal, e.maturity_date],
        );
        await enqueueMessage(db, {
          messageType: 'redemption.notification',
          recipientOrganizationId: x.organizationId,
          correlationId: e.event_id,
          schemaVersion: 1,
          payload: {
            entitlementId: x.entitlementId,
            eventId: e.event_id,
            reference: row.reference,
            instanceId: e.instance_id,
            rdInstance: rd.instanceId.toLowerCase(),
            seriesCode: e.series_code,
            beneficiary: row.beneficiary,
            nominal: x.nominal,
            amount: x.nominal,
            maturityDate: Number(e.maturity_date),
            checkpoint: e.checkpoint!,
          },
        });
      }
      await engine.mark(attempt, 'SETTLED', funding, db);
    });
  }

  /** At Maturity the DFABI hook moves to MATURED; the event is SETTLED once every holder is paid. */
  async function mature(e: EventRow, paladin: PaladinAdapter) {
    if (!e.funding?.matured && seconds(now()) >= Number(e.maturity_date)) {
      const series = await biSeries(pool, { instanceId: e.instance_id });
      if (series) {
        await ledgerWrite(pool, `${fundingOperation}/${e.event_id}/matured`, (key) => paladin.sendToHook(key, series.group, series.hook, dfabiSigningIdentities.policyAdmin, 'setStatus', [dfabiStatus.MATURED, keccakText(`redemption-event/${e.id}`)]));
        if (registry) {
          await ledgerWrite(pool, `${fundingOperation}/${e.event_id}/registry-matured`, (key) => paladin.setRegistryStatus(key, registry, dfabiSigningIdentities.registrar, e.instance_id, 'MATURED'));
        }
        await pool.query(`UPDATE redemption_event SET funding = funding || '{"matured": true}' WHERE id = $1`, [e.id]);
      }
    }
    await pool.query(
      `UPDATE redemption_event SET status = 'SETTLED' WHERE id = $1 AND status = 'FUNDED'
          AND NOT EXISTS (SELECT 1 FROM redemption WHERE event_id = $2 AND status <> 'SETTLED')`,
      [e.id, e.event_id],
    );
  }

  // ---- BI: one holder's Redemption ----

  async function biStep(r: RedemptionRow, paladin: PaladinAdapter): Promise<boolean> {
    const [series, rd] = [await biSeries(pool, { instanceId: r.instance_id }), await rdInstance(pool)];
    if (!series || !rd) return wait(r, 'the Series or RD has no active Asset Instance');
    if (r.status === 'OPEN') {
      if (r.authorization_status === 'RESERVED') {
        // The hook's handleDelegateUnlock follows a cancelled atom in its own transaction: record RELEASED once it lands.
        const { status } = await paladin.paymentAuthorization(rd.group, rd.hook, r.entitlement_id);
        if (status !== 'RESERVED') await pool.query('UPDATE redemption SET authorization_status = $2, updated_at = now() WHERE entitlement_id = $1', [r.entitlement_id, status]);
      }
      // The guard refuses before Maturity on Besu time (T23): BI sends nothing that must revert, reading Maturity from
      // AssetRegistry as the guard does, a few seconds late so Besu's next block (and its gas estimate) is past it.
      const maturity = registry ? (await paladin.registryEntry(registry, r.instance_id)).metadata.maturityDate : Number(r.maturity_date);
      if (!maturity || seconds(now()) < maturity + executionMarginSeconds) return false;
      // A new attempt only once the last ended, and only with the authorization usable again (never a RESERVED one).
      const last = await engine.find(operationType, r.reference);
      if (last && (last.status === 'PENDING' || last.status === 'UNKNOWN')) return wait(r, 'the last attempt has not ended');
      const authorization = await paladin.paymentAuthorization(rd.group, rd.hook, r.entitlement_id);
      if (authorization.status !== 'AUTHORIZED' && authorization.status !== 'RELEASED') return wait(r, `the Payment Authorization is ${authorization.status}`);
      await advance(pool, r.entitlement_id, 'PREPARING', {
        attempt_number: (last?.attemptNumber ?? 0) + 1,
        deadline: new Date(now().getTime() + atomDeadlineMs),
        rd_lock: null,
        atom: null,
        authorization_status: authorization.status,
      });
      return true;
    }

    const attempt = await attemptFor(r, r.deadline!);
    const biAtom = atomIdentity(attempt);
    if (r.atom && r.status !== 'LEDGER_SETTLED' && (await paladin.atom(r.atom)).status === 'EXECUTED') return ledgerSettled(r, attempt);
    if (recoverable.includes(r.status) && engine.phase(attempt) === 'recovery') return recoveryPending(r, attempt);
    const event = (await pool.query<{ funding: EventRow['funding'] }>(`SELECT funding FROM redemption_event WHERE event_id = $1 AND status = 'FUNDED'`, [r.event_id])).rows[0];
    if (!event) return wait(r, 'the Redemption Event is not funded');
    const salt = event.funding!.batchSalt!;
    const settlement = { kind: 'REDEMPTION' as const, seriesInstance: r.instance_id, rdInstance: r.rd_instance, deadline: seconds(r.deadline!), tradeCommitment: redemptionCommitment(r.entitlement_id, r.attempt_number) };

    if (r.status === 'PREPARING') {
      if (!engine.executable(attempt)) return wait(r, 'past D_redemption before the Treasury lock; recovery ends the attempt');
      const to = [{ to: `${r.organization_id}.rd.settlement@${r.organization_id}`, amount: r.amount }];
      // The payment names its authorization to the RD hook, and the Entitlement of this very Series to the Series' hook.
      const pays = paymentData({ first: paymentKey(r.entitlement_id, salt), seriesNoto: series.noto, reference: r.entitlement_id, salt });
      let leg: PreparedLock | undefined;
      const prepare = async (key: string) => (leg = await paladin.createTransferLock(key, rd.noto, treasury!, to, pays)).receipt;
      const lock = await engine.submit(attempt, 'treasury-lock', prepare, { newOperation: true });
      if (lock.status !== 'success') return wait(r, `the Treasury lock is not confirmed: ${lock.status === 'failed' ? lock.failure : (lock.reason ?? 'submitted, not confirmed')}`);
      if (!leg) await prepare(keyOf(attempt, 'treasury-lock'));
      const { receipt: _, ...rdLock } = leg!;
      await engine.track(attempt, { lock: { noto: rd.noto, lockId: rdLock.lockId, owner: treasury!, amount: r.amount, cancelCall: rdLock.cancelCall } });
      await advance(pool, r.entitlement_id, 'PREPARED', { rd_lock: rdLock, authorization_status: 'RESERVED' });
      return true;
    }

    if (r.status === 'PREPARED') {
      if (!engine.executable(attempt)) return wait(r, 'past D_redemption without an atom; recovery returns the legs');
      if (!factory) return wait(r, 'no RestrictedAtomFactory is configured (ATOM_FACTORY_ADDRESS)');
      const biExecutor = (await paladin.resolveSigningIdentity(biAtom)).toLowerCase();
      // Only the Series' hook group runs it, with the burn; BI's per-atom identity can only cancel it.
      const executors = [series.group.address];
      const rdLeg = r.rd_lock as PreparedLock;
      let created: { atom: string; transactionHash: string } | undefined;
      const create = async (key: string) => {
        const c = await paladin.createAtom(key, factory, biAtom, settlement, [rdLeg], executors, [biExecutor]);
        created = { atom: c.atom, transactionHash: c.receipt.transactionHash };
        return c.receipt;
      };
      const sent = await engine.submit(attempt, 'atom', create);
      if (sent.status !== 'success') return wait(r, `the atom is not created: ${sent.status === 'failed' ? sent.failure : 'submitted, not confirmed'}; recovery returns the legs after D_redemption`);
      if (!created) await create(keyOf(attempt, 'atom'));
      const { atom, transactionHash } = created!;
      await engine.track(attempt, { atom: { address: atom, canceller: biAtom } });
      const problems = await verifyAtom(paladin, besu, atom, { receive: [], give: [rdLeg], identity: biExecutor, executors, cancellers: [biExecutor], factory, deployment: transactionHash, settlement: { ...settlement, guard } });
      if (problems.length) return wait(r, `BI does not delegate: ${problems.join('; ')}`);
      await advance(pool, r.entitlement_id, 'DELEGATING', { atom, atom_transaction: transactionHash });
      return true;
    }

    if (r.status === 'DELEGATING') {
      if (!engine.executable(attempt)) return wait(r, 'past D_redemption before the payment was delegated; recovery cancels the atom');
      const sent = await engine.submit(attempt, 'treasury-delegate', (key) => paladin.delegateLock(key, rd.noto, treasury!, r.rd_lock!.lockId!, r.atom!), { newOperation: true });
      if (sent.status !== 'success') return wait(r, `BI's delegation is not confirmed: ${sent.status === 'failed' ? sent.failure : 'submitted, not confirmed'}`);
      const on = await paladin.notoLock(rd.noto, r.rd_lock!.lockId!);
      if (!on.active || !same(on.spender, r.atom!)) return wait(r, 'the delegation is not on the ledger yet');
      await advance(pool, r.entitlement_id, 'EXECUTING');
      return true;
    }

    if (r.status === 'EXECUTING') {
      if (!engine.executable(attempt)) return wait(r, 'past D_redemption; the atom is not executed: recovery cancels it');
      const holder = `${r.organization_id}.dfabi.holding@${r.organization_id}`;
      const sent = await engine.submit(attempt, 'burn', (key) =>
        paladin.burnNotoFrom(key, series.noto, dfabiSigningIdentities.redeemer, holder, r.nominal, redemptionData(r.event_id, r.atom!, salt)),
      );
      if (sent.status === 'pending') return wait(r, `the burn's outcome is unknown: ${sent.reason ?? 'submitted, not confirmed'}`);
      const atom = await paladin.atom(r.atom!);
      if (atom.status === 'EXECUTED') return ledgerSettled(r, attempt, sent.status === 'success' ? sent.receipt : undefined);
      return wait(r, `the atom is ${atom.status}${sent.status === 'failed' ? `: ${sent.failure}` : ''}`);
    }

    if (r.status === 'LEDGER_SETTLED') {
      // SETTLED from canonical state: the lock ended, the RD outputs confirmed, and the hook's callback consumed the
      // authorization (T21). A final atom whose callback is incomplete stays here, and its authorization is never reused.
      const [rdLock, authorization] = await Promise.all([paladin.notoLock(rd.noto, r.rd_lock!.lockId!), paladin.paymentAuthorization(rd.group, rd.hook, r.entitlement_id)]);
      const states = await paladin.notoStates(rd.noto, r.rd_lock!.spendOutputs);
      if (rdLock.active || !states.length || states.some((s) => !s.confirmed)) return wait(r, "the payment's canonical state does not show the settlement yet");
      if (authorization.status !== 'CONSUMED') return wait(r, `the atom is final but the Payment Authorization is ${authorization.status}: the hook's callback is incomplete`);
      await transaction(pool, async (db) => {
        await advance(db, r.entitlement_id, 'SETTLED', { authorization_status: 'CONSUMED' });
        await enqueueMessage(db, {
          messageType: 'redemption.paid',
          recipientOrganizationId: r.organization_id,
          correlationId: r.reference,
          schemaVersion: 1,
          payload: { entitlementId: r.entitlement_id, atom: r.atom!, transactionHash: r.atom_transaction!, spendOutputs: r.rd_lock!.spendOutputs },
        });
      });
      return false;
    }
    return false; // RECOVERY_PENDING waits for the engine
  }

  // ---- the holder bank ----

  async function registered(instanceId: string) {
    const { rows } = await pool.query<{ noto_address: string }>(`SELECT noto_address FROM registry_instance WHERE lower(instance_id) = $1 AND status <> 'COMPROMISED'`, [instanceId]);
    return rows[0]?.noto_address;
  }

  async function bankStep(r: RedemptionRow, paladin: PaladinAdapter): Promise<boolean> {
    if (!r.atom) return false; // the bank does nothing: BI burns the holding and pays from Maturity
    const rdNoto = await registered(r.rd_instance);
    if (!rdNoto) return wait(r, 'RD is not in AssetRegistry');
    // BI's word is not enough: the atom is the factory's and final, and this node holds the principal in the bank's own Wallet.
    if (!factory || !(await paladin.atomsDeployed(factory, r.atom_transaction!)).some((a) => same(a, r.atom!))) return wait(r, 'the named payment is no atom of the configured factory');
    if ((await paladin.atom(r.atom)).status !== 'EXECUTED') return wait(r, 'the named atom is not final on this node');
    const own = await paladin.resolveSigningIdentity(wallet('rd.settlement')!);
    const states = await paladin.notoStates(rdNoto, r.rd_lock!.spendOutputs);
    const paid = states.filter((s) => s.confirmed && same(s.owner, own)).reduce((sum, s) => sum + BigInt(s.amount), 0n);
    if (paid !== BigInt(r.amount)) return wait(r, `the named payment gave ${paid} to the bank's RD Settlement Wallet, not the principal`);
    await advance(pool, r.entitlement_id, 'SETTLED', { finality: { atom: r.atom } });
    return false;
  }

  async function run(paladin: PaladinAdapter) {
    if (bi && mockRtgs) {
      const { rows } = await pool.query<EventRow>(`SELECT ${eventColumns} FROM redemption_event WHERE status IN ('APPROVED', 'FUNDED') ORDER BY created_at`);
      for (const e of rows) {
        try {
          if (e.status === 'APPROVED') await fund(e, paladin, mockRtgs);
          else await mature(e, paladin);
        } catch (err) {
          await pool.query('UPDATE redemption_event SET failure = $2 WHERE id = $1', [e.id, { code: 'funding-step-failed', message: (err instanceof Error ? err.message : String(err)).slice(0, 500) }]);
          log.warn({ errorCategory: 'redemption-funding-step-failed' }, 'Redemption Event funding step failed; it is retried');
        }
      }
      if (barrier && !barrier.open()) return;
    }
    const { rows } = await pool.query<{ entitlement_id: string }>(`SELECT entitlement_id FROM redemption WHERE status <> 'SETTLED' ORDER BY created_at`);
    // ponytail: one backend per Organization runs the engine's handlers one at a time; a second replica needs a per-row lock.
    for (const { entitlement_id } of rows) {
      for (;;) {
        const r = (await pool.query<RedemptionRow>(`SELECT ${columns} FROM redemption WHERE entitlement_id = $1`, [entitlement_id])).rows[0]!;
        if (r.status === 'SETTLED') break;
        try {
          if (!(await (bi ? biStep(r, paladin) : bankStep(r, paladin)))) break;
        } catch (err) {
          await pool.query('UPDATE redemption SET failure = $2, updated_at = now() WHERE entitlement_id = $1', [entitlement_id, `${r.status}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500)]);
          log.warn({ errorCategory: 'redemption-step-failed' }, 'Redemption step failed; it is retried');
          break;
        }
      }
    }
  }

  return {
    start() {
      engine.register({
        operationType,
        async run() {
          if (paladin) await run(paladin);
        },
        /** Recovery returned every lock: the attempt is over, the obligation is not. The Redemption is OPEN again. */
        async ended(attempt) {
          if (attempt.status !== 'CANCELLED') return;
          const { rows } = await pool.query<RedemptionRow>(`SELECT ${columns} FROM redemption WHERE reference = $1`, [attempt.businessReference]);
          const r = rows[0];
          if (!r || r.status === 'SETTLED' || r.status === 'LEDGER_SETTLED') return;
          let authorization: AuthorizationStatus | null = r.authorization_status;
          if (bi && paladin) {
            const rd = await rdInstance(pool);
            if (rd) authorization = (await paladin.paymentAuthorization(rd.group, rd.hook, r.entitlement_id)).status;
          }
          await advance(pool, r.entitlement_id, 'OPEN', { atom: null, authorization_status: authorization });
          await pool.query('UPDATE redemption SET failure = $2 WHERE entitlement_id = $1', [r.entitlement_id, `Attempt ${attempt.attemptNumber} was not settled by D_redemption: recovery returned the principal; BI tries again`]);
        },
      });
    },
  };
}

const raw = (description: string) => ({ type: 'string', pattern: '^[0-9]+$', description }) as const;
const redemptionSchema = {
  type: 'object',
  required: ['entitlementId', 'eventId', 'reference', 'seriesCode', 'organizationId', 'nominal', 'amount', 'maturityDate', 'status', 'history'],
  properties: {
    entitlementId: { type: 'string', description: 'The Redemption Entitlement id, also its Payment Authorization id' },
    eventId: { type: 'string' },
    reference: { type: 'string', description: "The business reference of the Redemption's Settlement Attempts" },
    seriesCode: { type: 'string' },
    organizationId: { type: 'string', description: 'The holder bank' },
    nominal: raw('DFABI burned, raw units'),
    amount: raw('RD principal paid, raw units'),
    maturityDate: { type: 'string', format: 'date-time' },
    status: { type: 'string', enum: redemptionStatuses },
    authorizationStatus: { type: ['string', 'null'], enum: ['AUTHORIZED', 'RESERVED', 'CONSUMED', 'RELEASED', null], description: 'BI: the Payment Authorization in the RD hook' },
    history: { type: 'array', items: { type: 'object', properties: { status: { type: 'string' }, at: { type: 'string' } } } },
    attemptNumber: { type: 'integer' },
    deadline: { type: ['string', 'null'], format: 'date-time', description: 'D_redemption of the current attempt' },
    atom: { type: ['string', 'null'] },
    failure: { type: ['string', 'null'] },
    finality: { type: ['object', 'null'], additionalProperties: true },
  },
} as const;

const toRedemption = (r: RedemptionRow) => ({
  entitlementId: r.entitlement_id,
  eventId: r.event_id,
  reference: r.reference,
  seriesCode: r.series_code,
  organizationId: r.organization_id,
  nominal: r.nominal,
  amount: r.amount,
  maturityDate: new Date(Number(r.maturity_date) * 1000).toISOString(),
  status: r.status,
  authorizationStatus: r.authorization_status,
  history: r.history,
  attemptNumber: r.attempt_number,
  deadline: r.deadline?.toISOString() ?? null,
  atom: r.atom,
  failure: r.failure,
  finality: r.finality,
});

const eventSchema = {
  type: 'object',
  required: ['id', 'eventId', 'instanceId', 'seriesCode', 'status', 'issuerAccount', 'tradingCutoff', 'maturityDate', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    eventId: { type: 'string' },
    instanceId: { type: 'string' },
    seriesCode: { type: 'string' },
    status: { type: 'string', enum: redemptionEventStatuses },
    issuerAccount: { type: 'string', description: "The Issuer's Mock RTGS account that funds it" },
    tradingCutoff: { type: 'string', format: 'date-time', description: 'The Redemption checkpoint instant' },
    maturityDate: { type: 'string', format: 'date-time' },
    checkpoint: { type: ['object', 'null'], properties: { blockNumber: { type: 'integer' }, blockHash: { type: 'string' }, timestamp: { type: 'integer' } } },
    holdings: { type: ['array', 'null'], items: { type: 'object', properties: { organizationId: { type: 'string' }, owner: { type: 'string' }, unlocked: raw('Unlocked DFABI'), locked: raw('Locked DFABI') } } },
    total: { type: ['string', 'null'], description: 'RD, raw units: the principal of every Redemption Entitlement' },
    conversionReference: { type: ['string', 'null'] },
    funding: { type: ['object', 'null'], additionalProperties: true, description: 'The Mock RTGS debit and the one mint to the Treasury Wallet' },
    failure: { type: ['object', 'null'], additionalProperties: true },
    makerId: { type: ['string', 'null'] },
    checkerId: { type: ['string', 'null'] },
    issuerRepresentativeId: { type: ['string', 'null'] },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

const toEvent = (e: EventRow) => ({
  id: e.id,
  eventId: e.event_id,
  instanceId: e.instance_id,
  seriesCode: e.series_code,
  status: e.status,
  issuerAccount: e.issuer_account,
  tradingCutoff: new Date(Number(e.trading_cutoff) * 1000).toISOString(),
  maturityDate: new Date(Number(e.maturity_date) * 1000).toISOString(),
  checkpoint: e.checkpoint,
  holdings: e.holdings,
  total: e.total,
  conversionReference: e.conversion_reference,
  funding: e.funding,
  failure: e.failure,
  makerId: e.maker_id,
  checkerId: e.checker_id,
  issuerRepresentativeId: e.issuer_representative_id,
  createdAt: e.created_at.toISOString(),
  decidedAt: e.decided_at?.toISOString() ?? null,
});

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };

export interface RedemptionRouteOptions {
  pool: pg.Pool;
  organization: OrganizationConfig;
  paladin?: PaladinAdapter;
  besu?: BesuAdapter;
  peers?: PeerDirectory;
  registry?: string;
}

/** Redemption Events on BI (snapshot, approvals) and Redemptions on both stacks. */
export async function maturityRedemptionRoutes(app: FastifyInstance, { pool, organization, paladin, besu, peers, registry }: RedemptionRouteOptions) {
  const findEvent = async (id: string) => {
    const { rows } = await pool.query<EventRow>(`SELECT ${eventColumns} FROM redemption_event WHERE id = $1`, [id]);
    if (!rows[0]) throw new Problem(404, 'not-found', 'No such Redemption Event');
    return rows[0];
  };

  app.get(
    '/v1/redemptions',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'] },
      schema: { summary: "Redemptions, newest first: BI sees every holder's, a bank only its own", response: { 200: { type: 'array', items: redemptionSchema }, ...errors } },
    },
    // ponytail: unpaged; one Redemption per holder bank per Series.
    async () => (await pool.query<RedemptionRow>(`SELECT ${columns} FROM redemption ORDER BY created_at DESC, entitlement_id`)).rows.map(toRedemption),
  );

  if (organization.role === 'bank') return;

  app.get(
    '/v1/redemption-events',
    {
      config: { access: ['bi.operator', 'bi.approver', 'bi.supervisor', 'bi.issuer-rep'] },
      schema: { summary: 'Redemption Events, newest first', response: { 200: { type: 'array', items: eventSchema }, ...errors } },
    },
    async () => (await pool.query<EventRow>(`SELECT ${eventColumns} FROM redemption_event ORDER BY created_at DESC, id`)).rows.map(toEvent),
  );

  app.post<{ Body: { assetInstanceId: string } }>(
    '/v1/redemption-events',
    {
      config: { access: ['bi.operator'] },
      schema: {
        summary: "Take a Series' Redemption checkpoint snapshot at its trading cutoff and calculate the Redemption Entitlements (BI Operator)",
        body: { type: 'object', required: ['assetInstanceId'], additionalProperties: false, properties: { assetInstanceId: { type: 'string', format: 'uuid' } } },
        response: { 201: eventSchema, ...errors, 502: problemResponse },
      },
    },
    async (request, reply) => {
      const action = 'take-redemption-snapshot';
      const target = `asset-instance ${request.body.assetInstanceId}`;
      if (!paladin || !besu || !registry) throw new Problem(502, 'ledger-unconfigured', 'This Organization has no Paladin or Besu node or AssetRegistry configured');
      const s = await biSeries(pool, { id: request.body.assetInstanceId });
      if (!s || s.series_code === 'RD') return refuse(pool, request, action, target, new Problem(409, 'no-series', 'Not an active DFABI Series'));
      const { metadata } = await paladin.registryEntry(registry, s.instance_id);
      if (!metadata.tradingCutoff || !metadata.maturityDate) return refuse(pool, request, action, target, new Problem(409, 'no-trading-cutoff', 'The Series has no trading cutoff or maturity date in AssetRegistry'));
      const eventId = eventIdOf(s.instanceId);
      const live = await pool.query(`SELECT 1 FROM redemption_event WHERE event_id = $1 AND status NOT IN ('SNAPSHOT_FAILED', 'REJECTED')`, [eventId]);
      if (live.rowCount) return refuse(pool, request, action, target, new Problem(409, 'redemption-event-exists', 'The Series already has a Redemption Event'));

      const holders = new Map<string, string>();
      try {
        for (const bank of (peers?.organizationIds() ?? []).filter((o) => o !== biOrganizationId)) {
          holders.set((await paladin.resolveSigningIdentity(`${bank}.dfabi.holding@${bank}`)).toLowerCase(), bank);
        }
      } catch {
        throw new Problem(502, 'wallet-unresolved', "A bank's Wallet could not be resolved through its node; try again");
      }
      const issuerAccount = s.configuration.issuer === 'GOVERNMENT' ? 'government.rkun' : 'bi.monetary-operations';
      const base = [eventId, s.instanceId, s.series_code, issuerAccount, metadata.tradingCutoff, metadata.maturityDate, request.user!.id];
      let snapshot;
      try {
        snapshot = await recordSnapshot({ paladin, besu }, { noto: s.noto, group: s.group, hook: s.hook, instant: metadata.tradingCutoff, holders });
      } catch (err) {
        if (!(err instanceof SnapshotRefusal)) throw err;
        if (err.code === 'checkpoint-not-reached' || err.code === 'mirror-lagging') return refuse(pool, request, action, target, new Problem(409, err.code, err.message, 'Try again later; nothing was recorded'));
        await pool.query(
          `INSERT INTO redemption_event (event_id, instance_id, series_code, issuer_account, trading_cutoff, maturity_date, maker_id, status, failure) VALUES ($1, $2, $3, $4, $5, $6, $7, 'SNAPSHOT_FAILED', $8)`,
          [...base, { code: err.code, message: err.message }],
        );
        return refuse(pool, request, action, target, new Problem(409, err.code, err.message, 'The Redemption checkpoint snapshot failed reconciliation; no Entitlement was finalized'));
      }
      const holdings = snapshot.holdings.filter((h) => BigInt(h.unlocked) + BigInt(h.locked) > 0n);
      if (!holdings.length) return refuse(pool, request, action, target, new Problem(409, 'nothing-entitled', 'No bank held the Series at the trading cutoff'));
      const total = holdings.reduce((sum, h) => sum + BigInt(h.unlocked) + BigInt(h.locked), 0n);
      let id = '';
      await transaction(pool, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO redemption_event (event_id, instance_id, series_code, issuer_account, trading_cutoff, maturity_date, maker_id, status, checkpoint, holdings, total)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING_APPROVAL', $8, $9, $10) RETURNING id`,
          [...base, snapshot.checkpoint, JSON.stringify(holdings), String(total)],
        );
        id = rows[0]!.id;
        await audit(db, request, action, 'allowed', `redemption-event ${id}`);
      });
      return reply.code(201).send(toEvent(await findEvent(id)));
    },
  );

  /** A decision on a Redemption Event: the BI Approver's, then for SBN the Issuer Representative's; never its maker's. */
  const decide = async (request: FastifyRequest<{ Params: { id: string } }>, decision: 'approve' | 'issuer-approve' | 'reject') => {
    const action = `${decision}-redemption-event`;
    const e = await findEvent(request.params.id);
    const target = `redemption-event ${e.id}`;
    const roles = request.user!.roles;
    const awaiting = e.status === 'PENDING_APPROVAL' ? 'bi.approver' : e.status === 'PENDING_ISSUER_APPROVAL' ? 'bi.issuer-rep' : null;
    if (decision === 'approve' && e.status !== 'PENDING_APPROVAL') await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Redemption Event is not PENDING_APPROVAL'));
    if (decision === 'issuer-approve' && e.status !== 'PENDING_ISSUER_APPROVAL') await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Redemption Event is not PENDING_ISSUER_APPROVAL'));
    if (decision === 'reject' && (!awaiting || !roles.includes(awaiting))) await refuse(pool, request, action, target, new Problem(409, 'wrong-status', 'The Redemption Event does not await your decision'));
    await assertMayDecide(pool, request, action, target, { maker: e.maker_id, deciders: [e.checker_id], approves: decision !== 'reject' });
    let to: EventStatus = 'REJECTED';
    if (decision === 'approve') {
      const s = await biSeries(pool, { instanceId: e.instance_id });
      to = s?.configuration.issuerApprovalRequired ? 'PENDING_ISSUER_APPROVAL' : 'APPROVED';
    } else if (decision === 'issuer-approve') to = 'APPROVED';
    const decider = awaiting === 'bi.issuer-rep' ? 'issuer_representative_id' : 'checker_id';
    await transaction(pool, async (db) => {
      const { rowCount } = await db.query(`UPDATE redemption_event SET status = $2, ${decider} = $3, decided_at = now() WHERE id = $1 AND status = $4`, [e.id, to, request.user!.id, e.status]);
      if (!rowCount) throw new Problem(409, 'wrong-status', 'The Redemption Event changed meanwhile');
      await audit(db, request, action, 'allowed', target);
    });
    return toEvent(await findEvent(e.id));
  };

  const decisions = [
    ['approve', ['bi.approver'], "Approve a Redemption Event's Entitlements (BI Approver, never its maker); an SBN Series then awaits the Issuer Representative"],
    ['issuer-approve', ['bi.issuer-rep'], "Give the Issuer's approval to a Redemption Event the BI Approver approved (Issuer Representative); funding follows"],
    ['reject', ['bi.approver', 'bi.issuer-rep'], 'Reject the Redemption Event awaiting your decision'],
  ] as const;
  for (const [decision, access, summary] of decisions) {
    app.post<{ Params: { id: string } }>(
      `/v1/redemption-events/:id/${decision}`,
      { config: { access }, schema: { summary, params: idParams, response: { 200: eventSchema, ...errors } } },
      (request) => decide(request, decision),
    );
  }
}
