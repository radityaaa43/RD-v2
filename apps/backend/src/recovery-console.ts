// The Recovery Console (spec §9.8, ADR-0013, ADR-0024): one per Organization. It shows Settlement Attempts with their
// canonical state and incidents with their lifecycle, and its manual actions are Instructions under maker-checker: a recovery
// of a Settlement Attempt, which the Recovery Engine runs from canonical state with the attempt's own Signing Identities
// only, and an incident's next step. No route writes an attempt, a lock or an incident directly: the ledger stays the truth.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type pg from 'pg';
import { auditSystem } from './audit.ts';
import type { OrganizationConfig } from './config.ts';
import { transaction } from './db.ts';
import { keysetPage, pageQuerySchema, pageSchema } from './pagination.ts';
import { errorResponses as errors, Problem } from './problem.ts';
import { currentDfabiPause, currentPause } from './reconciliation.ts';
import { toAttempt, type AttemptRow, type RecoveryEngine, type RecoveryHandler } from './recovery.ts';

type Db = pg.Pool | pg.PoolClient;

export const recoveryPayload = {
  type: 'object',
  required: ['attemptId'],
  additionalProperties: false,
  properties: { attemptId: { type: 'string', format: 'uuid', description: 'The open Settlement Attempt to recover now' } },
} as const;

/**
 * Refuses a recovery the Recovery Engine would not start: an ended attempt, one with no lock or atom, or one still inside
 * its deadline (the grace period only delays recovery, so a manual start may skip it, never the deadline).
 */
export async function checkRecovery(db: Db, attemptId: string, now: Date, submitting: boolean) {
  const row = (await db.query<AttemptRow>('SELECT * FROM settlement_attempt WHERE id = $1', [attemptId])).rows[0];
  if (!row) throw new Problem(404, 'attempt-not-found', 'Settlement Attempt not found');
  const a = toAttempt(row);
  if (!['PENDING', 'UNKNOWN'].includes(a.status)) throw new Problem(409, 'attempt-ended', 'The Settlement Attempt has ended', `Status ${a.status}`);
  if (!a.atom && a.locks.length === 0) throw new Problem(409, 'nothing-to-recover', 'The Settlement Attempt holds no lock or atom');
  if (now < a.deadline) throw new Problem(409, 'attempt-executable', 'The Settlement Attempt is still within its deadline', 'Recovery starts only once the deadline has passed');
  const running = await db.query(
    `SELECT 1 FROM manual_recovery WHERE attempt_id = $1 AND outcome IS NULL
     UNION ALL SELECT 1 FROM instruction WHERE $2 AND operation = 'settlement-attempt.recover' AND status = 'pending' AND payload->>'attemptId' = $1::text`,
    [attemptId, submitting],
  );
  if (running.rowCount) throw new Problem(409, 'recovery-requested', 'A recovery of this Settlement Attempt is already requested or running');
}

/** Records the approved recovery, in the approval's transaction; the Recovery Engine runs it on its next pass. */
export async function approveRecovery(db: pg.PoolClient, instruction: { id: string; payload: object }, now: Date) {
  const { attemptId } = instruction.payload as { attemptId: string };
  await checkRecovery(db, attemptId, now, false);
  await db.query('INSERT INTO manual_recovery (instruction_id, attempt_id) VALUES ($1, $2)', [instruction.id, attemptId]);
}

/** Runs each approved recovery once the attempt is free, and audits how it ended; a write still in flight is run again. */
export function manualRecoveries({ pool, engine, log }: { pool: pg.Pool; engine: RecoveryEngine; log: FastifyBaseLogger }): RecoveryHandler {
  return {
    operationType: 'settlement-attempt.recover',
    async run() {
      const { rows } = await pool.query<{ instruction_id: string; attempt_id: string }>('SELECT instruction_id, attempt_id FROM manual_recovery WHERE outcome IS NULL ORDER BY created_at');
      for (const r of rows) {
        const outcome = await engine.recoverNow(r.attempt_id).catch((err: unknown) => {
          log.warn({ errorCategory: err instanceof Error ? err.name : 'unknown', attemptId: r.attempt_id }, 'Manual recovery failed; it is retried');
          return undefined;
        });
        if (!outcome || outcome === 'waiting') continue;
        await transaction(pool, async (db) => {
          await db.query('UPDATE manual_recovery SET outcome = $2, updated_at = now() WHERE instruction_id = $1', [r.instruction_id, outcome]);
          await auditSystem(db, 'manual-recovery', 'allowed', `settlement-attempt.recover ${r.instruction_id} ${outcome}`);
        });
      }
    },
  };
}

const incidentStatuses = ['OPEN', 'INVESTIGATING', 'RESOLVED'] as const;
/** The one step that may follow each status: opened, investigated, resolved. */
const nextStatus: Record<string, string> = { OPEN: 'INVESTIGATING', INVESTIGATING: 'RESOLVED' };

export const incidentPayload = {
  type: 'object',
  required: ['incidentId', 'status', 'note'],
  additionalProperties: false,
  properties: {
    incidentId: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['INVESTIGATING', 'RESOLVED'] },
    note: { type: 'string', minLength: 1, maxLength: 500, description: 'What was found or done' },
  },
} as const;

export interface IncidentUpdate {
  incidentId: string;
  status: 'INVESTIGATING' | 'RESOLVED';
  note: string;
}

/**
 * Refuses a step out of order, and a resolution while its cause is still there: a pause it raised still in force, its
 * escalated Settlement Attempt still open, or the latest reconciliation run still naming it.
 */
export async function checkIncidentUpdate(db: Db, update: IncidentUpdate, submitting: boolean) {
  const incident = (await db.query<{ kind: string; key: string; status: string }>('SELECT kind, key, status FROM incident WHERE id = $1 FOR UPDATE', [update.incidentId])).rows[0];
  if (!incident) throw new Problem(404, 'incident-not-found', 'Incident not found');
  if (nextStatus[incident.status] !== update.status) {
    throw new Problem(409, 'incident-out-of-order', `An incident ${incident.status.toLowerCase()} cannot become ${update.status.toLowerCase()}`, 'Opened, investigated, then resolved');
  }
  if (submitting) {
    const pending = await db.query(`SELECT 1 FROM instruction WHERE operation = 'incident.update' AND status = 'pending' AND payload->>'incidentId' = $1::text`, [update.incidentId]);
    if (pending.rowCount) throw new Problem(409, 'incident-update-requested', 'A step of this incident already waits for approval');
  }
  if (update.status !== 'RESOLVED') return;
  const rdPause = await currentPause(db);
  const seriesPaused = await db.query<{ series_code: string }>('SELECT DISTINCT series_code FROM dfabi_pause WHERE incident_id = $1', [update.incidentId]);
  const dfabiPauses = await Promise.all(seriesPaused.rows.map((r) => currentDfabiPause(db, r.series_code)));
  if ((rdPause?.paused && rdPause.incident_id === update.incidentId) || dfabiPauses.some((p) => p?.paused && p.incident_id === update.incidentId)) {
    throw new Problem(409, 'pause-in-force', 'The pause this incident raised is still in force', 'Lift it first');
  }
  if (incident.kind === 'settlement-attempt-escalated') {
    const open = await db.query(`SELECT 1 FROM settlement_attempt WHERE id::text = $1 AND status IN ('PENDING', 'UNKNOWN')`, [incident.key]);
    if (open.rowCount) throw new Problem(409, 'attempt-open', 'The escalated Settlement Attempt is still open');
  }
  const found = await db.query(
    'SELECT 1 FROM reconciliation_finding WHERE incident_id = $1 AND run_id = (SELECT id FROM reconciliation_run ORDER BY started_at DESC, id DESC LIMIT 1)',
    [update.incidentId],
  );
  if (found.rowCount) throw new Problem(409, 'incident-still-found', 'The latest reconciliation run still finds this difference');
}

/** Moves the incident on approval, in the approval's transaction, and records the step with its Instruction. */
export async function approveIncidentUpdate(db: pg.PoolClient, instruction: { id: string; payload: object }) {
  const update = instruction.payload as IncidentUpdate;
  await checkIncidentUpdate(db, update, false);
  await db.query('UPDATE incident SET status = $2 WHERE id = $1', [update.incidentId, update.status]);
  await db.query('INSERT INTO incident_event (incident_id, status, note, instruction_id) VALUES ($1, $2, $3, $4)', [update.incidentId, update.status, update.note, instruction.id]);
}

const attemptSchema = {
  type: 'object',
  required: ['id', 'operationType', 'businessReference', 'attemptNumber', 'parties', 'status', 'deadline', 'phase', 'stale', 'locks', 'atom', 'escalatedAt', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    operationType: { type: 'string' },
    businessReference: { type: 'string' },
    attemptNumber: { type: 'integer' },
    parties: { type: 'array', items: { type: 'string' } },
    status: { type: 'string' },
    deadline: { type: 'string', format: 'date-time' },
    phase: { type: 'string', enum: ['execution', 'grace', 'recovery'] },
    stale: { type: 'boolean', description: 'Open, holding a lock or atom, and past its deadline' },
    locks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['lockId', 'amount', 'ownerOrganization'],
        properties: { lockId: { type: 'string' }, amount: { type: 'string' }, ownerOrganization: { type: 'string' } },
      },
    },
    atom: { type: ['object', 'null'], required: ['address'], properties: { address: { type: 'string' } } },
    escalatedAt: { type: ['string', 'null'], format: 'date-time' },
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

const incidentSchema = {
  type: 'object',
  required: ['id', 'kind', 'detail', 'status', 'raisedAt', 'events'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    kind: { type: 'string' },
    detail: { type: 'object', additionalProperties: true },
    status: { type: 'string', enum: incidentStatuses },
    raisedAt: { type: 'string', format: 'date-time' },
    events: {
      type: 'array',
      description: 'Each approved step after the incident was opened, oldest first',
      items: {
        type: 'object',
        required: ['status', 'note', 'instructionId', 'makerId', 'checkerId', 'at'],
        properties: {
          status: { type: 'string' },
          note: { type: 'string' },
          instructionId: { type: 'string', format: 'uuid' },
          makerId: { type: 'string' },
          checkerId: { type: 'string' },
          at: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
} as const;

const readers = ['bi.operator', 'bi.approver', 'bi.supervisor', 'bank.operator', 'bank.approver', 'bank.viewer'] as const;
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;

/** The console's reads: Settlement Attempts with their canonical state, and incidents with their history. */
export async function recoveryConsoleRoutes(
  app: FastifyInstance,
  { pool, engine, organization, canInspect }: { pool: pg.Pool; engine: RecoveryEngine; organization: OrganizationConfig; canInspect: boolean },
) {
  const toView = (r: AttemptRow & { created_at: Date }) => {
    const a = toAttempt(r);
    const phase = engine.phase(a);
    const open = a.status === 'PENDING' || a.status === 'UNKNOWN';
    return {
      id: a.id,
      operationType: a.operationType,
      businessReference: a.businessReference,
      attemptNumber: a.attemptNumber,
      parties: a.parties,
      status: a.status,
      deadline: a.deadline.toISOString(),
      phase,
      stale: open && (!!a.atom || a.locks.length > 0) && phase !== 'execution',
      // Signing Identities stay in the backend: a lock shows only whose it is.
      locks: a.locks.map((l) => ({ lockId: l.lockId, amount: l.amount, ownerOrganization: l.owner.includes('@') ? l.owner.split('@')[1]! : organization.id })),
      atom: a.atom && { address: a.atom.address },
      escalatedAt: a.escalatedAt?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    };
  };

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/settlement-attempts',
    {
      config: { access: readers },
      schema: { summary: "This Organization's Settlement Attempts, newest first", querystring: pageQuerySchema, response: { 200: pageSchema(attemptSchema), ...errors } },
    },
    async (request) =>
      keysetPage<AttemptRow & { created_at: Date; created_at_key: string }>(
        pool,
        request.query,
        `SELECT *, created_at::text AS created_at_key FROM settlement_attempt
          WHERE $1::timestamptz IS NULL OR (created_at, id) < ($1::timestamptz, $2::uuid)
          ORDER BY created_at DESC, id DESC LIMIT $3`,
        toView,
        (r) => [r.created_at_key, r.id],
      ),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/settlement-attempts/:id',
    {
      config: { access: readers },
      schema: {
        summary: 'One Settlement Attempt: its record, what canonical state shows of it now and the action it allows (spec §9.3), and its manual recoveries',
        params: idParams,
        response: {
          200: {
            type: 'object',
            required: [...attemptSchema.required, 'transactions', 'canonical', 'canonicalFailure', 'recoveries'],
            properties: {
              ...attemptSchema.properties,
              transactions: { type: 'object', additionalProperties: true, description: 'Receipts by step: progress only, never finality' },
              canonical: {
                type: ['object', 'null'],
                description: 'Read from this Organization’s node now; null once the attempt has ended or when the node cannot be read',
                properties: {
                  atom: { type: 'string' },
                  mayCancelAtom: { type: 'boolean' },
                  locks: { type: 'array', items: { type: 'object', additionalProperties: true } },
                  action: { type: 'object', additionalProperties: true },
                },
              },
              canonicalFailure: { type: ['string', 'null'] },
              recoveries: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['instructionId', 'outcome', 'requestedAt'],
                  properties: { instructionId: { type: 'string' }, outcome: { type: ['string', 'null'] }, requestedAt: { type: 'string', format: 'date-time' } },
                },
              },
            },
          },
          ...errors,
        },
      },
    },
    async (request) => {
      const row = (await pool.query<AttemptRow & { created_at: Date }>('SELECT * FROM settlement_attempt WHERE id = $1', [request.params.id])).rows[0];
      if (!row) throw new Problem(404, 'attempt-not-found', 'Settlement Attempt not found');
      const view = toView(row);
      let canonical = null;
      let canonicalFailure: string | null = null;
      if (canInspect && (row.status === 'PENDING' || row.status === 'UNKNOWN')) {
        canonical = await engine.canonical(row.id).catch((err: unknown) => {
          canonicalFailure = err instanceof Error ? err.message.slice(0, 200) : 'the node could not be read';
          return null;
        });
      }
      const recoveries = await pool.query<{ instruction_id: string; outcome: string | null; created_at: Date }>(
        'SELECT instruction_id, outcome, created_at FROM manual_recovery WHERE attempt_id = $1 ORDER BY created_at',
        [row.id],
      );
      return {
        ...view,
        transactions: row.transactions,
        canonical,
        canonicalFailure,
        recoveries: recoveries.rows.map((r) => ({ instructionId: r.instruction_id, outcome: r.outcome, requestedAt: r.created_at.toISOString() })),
      };
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/incidents',
    {
      // The BI Policy Administrator lifts the pauses incidents raise.
      config: { access: [...readers, 'bi.policy-admin'] },
      schema: { summary: "This Organization's incidents, newest first, with each step of their lifecycle", querystring: pageQuerySchema, response: { 200: pageSchema(incidentSchema), ...errors } },
    },
    async (request) =>
      keysetPage<{ id: string; kind: string; detail: object; status: string; raised_at: Date; raised_at_key: string; events: object[] }>(
        pool,
        request.query,
        `SELECT i.id, i.kind, i.detail, i.status, i.raised_at, i.raised_at::text AS raised_at_key,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('status', e.status, 'note', e.note, 'instructionId', e.instruction_id,
                                                              'makerId', x.maker_id, 'checkerId', x.checker_id, 'at', e.created_at) ORDER BY e.created_at)
                            FROM incident_event e JOIN instruction x ON x.id = e.instruction_id WHERE e.incident_id = i.id), '[]') AS events
           FROM incident i
          WHERE $1::timestamptz IS NULL OR (i.raised_at, i.id) < ($1::timestamptz, $2::uuid)
          ORDER BY i.raised_at DESC, i.id DESC LIMIT $3`,
        (r) => ({ id: r.id, kind: r.kind, detail: r.detail, status: r.status, raisedAt: r.raised_at.toISOString(), events: r.events }),
        (r) => [r.raised_at_key, r.id],
      ),
  );
}
