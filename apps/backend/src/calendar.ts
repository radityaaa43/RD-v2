import messageTypes from '@rd-v2/business-messages/message-types.json' with { type: 'json' };
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, refuse } from './audit.ts';
import type { Access } from './auth.ts';
import { canonicalize, payloadProblem, type Envelope } from './business-message.ts';
import { biOrganizationId } from './config.ts';
import { addBusinessDays, versionInEffect, wibDate, type CalendarVersion } from './business-calendar.ts';
import { enqueueMessage, peerGet, type Messaging } from './messaging.ts';
import type { PeerDirectory } from './peers.ts';
import { decodeCursor, pageQuerySchema, pageSchema, rethrowInvalidCursor, toPage } from './pagination.ts';
import { errorResponses as errors, Problem } from './problem.ts';

/** The calendar.version payload schema (packages/business-messages) is the one definition of a version's fields. */
const versionFields = messageTypes['calendar.version']['1'].properties;

/** Every version this Organization holds, oldest first. */
export async function heldVersions(db: pg.Pool | pg.PoolClient): Promise<CalendarVersion[]> {
  return (await db.query<{ calendar: CalendarVersion }>('SELECT calendar FROM calendar_version ORDER BY version')).rows.map((r) => r.calendar);
}

const versionSchema = {
  type: 'object',
  required: ['identifier', 'version', 'effectiveDate', 'timezone', 'businessDays', 'holidays', 'acknowledgedBy'],
  properties: {
    ...versionFields,
    acknowledgedBy: { type: 'array', items: { type: 'string' }, description: 'Banks that stored and acknowledged this version (BI only)' },
  },
} as const;

const versionParams = { type: 'object', required: ['version'], properties: { version: { type: 'integer', minimum: 1 } } } as const;

const findVersion = async (db: pg.Pool, version: number) =>
  (await db.query<{ calendar: CalendarVersion }>('SELECT calendar FROM calendar_version WHERE version = $1', [version])).rows[0]?.calendar;

const versionNotFound = () => new Problem(404, 'calendar-version-not-found', 'Business Calendar version not found');

/** On BI's peer listener: its newest version, and one version as BI sent it, for a bank that does not hold it (spec §7.9). */
export async function calendarPeerRoutes(app: FastifyInstance, { pool }: { pool: pg.Pool }) {
  // The newest version BI approved, delivered or not: what a bank checks a calendarVersion against.
  app.get('/v1/calendar-versions/latest', async () => {
    const latest = (await heldVersions(pool)).at(-1);
    if (!latest) throw versionNotFound();
    return latest;
  });
  app.get<{ Params: { version: number } }>('/v1/calendar-versions/:version', { schema: { params: versionParams } }, async (request) => {
    const version = await findVersion(pool, request.params.version);
    if (!version) throw versionNotFound();
    return version;
  });
}

/** Reading the Business Calendar: BI serves current and historical versions, a bank the versions it holds (spec §7.9). */
export async function calendarVersionRoutes(app: FastifyInstance, { pool, now, access }: { pool: pg.Pool; now: () => Date; access: Access }) {
  const config = { access };
  const withAcknowledgements = async (versions: CalendarVersion[]) => {
    const { rows } = await pool.query<{ version: number; organization_id: string }>(
      'SELECT version, organization_id FROM calendar_acknowledgement WHERE version = ANY($1) ORDER BY organization_id',
      [versions.map((v) => v.version)],
    );
    return versions.map((v) => ({ ...v, acknowledgedBy: rows.filter((r) => r.version === v.version).map((r) => r.organization_id) }));
  };
  const one = async (version: CalendarVersion | undefined) => {
    if (!version) throw versionNotFound();
    return (await withAcknowledgements([version]))[0];
  };

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/calendar-versions',
    { config, schema: { summary: 'Business Calendar versions, oldest first', querystring: pageQuerySchema, response: { 200: pageSchema(versionSchema), ...errors } } },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 1) : null;
      const { rows } = await pool
        .query<{ calendar: CalendarVersion }>('SELECT calendar FROM calendar_version WHERE version > $1::integer ORDER BY version LIMIT $2', [
          after?.[0] ?? 0,
          limit + 1,
        ])
        .catch(rethrowInvalidCursor(after));
      const page = toPage(rows, limit, (r) => r.calendar, (r) => [String(r.calendar.version)]);
      return { ...page, items: await withAcknowledgements(page.items) };
    },
  );

  app.get(
    '/v1/calendar-versions/current',
    { config, schema: { summary: 'The Business Calendar version in effect today (WIB)', response: { 200: versionSchema, ...errors } } },
    async () => one(versionInEffect(await heldVersions(pool), wibDate(now()))),
  );

  app.get<{ Params: { version: number } }>(
    '/v1/calendar-versions/:version',
    {
      config,
      schema: {
        summary: 'One Business Calendar version',
        params: versionParams,
        response: { 200: versionSchema, ...errors },
      },
    },
    async (request) => one(await findVersion(pool, request.params.version)),
  );
}

interface ChangeRow {
  id: string;
  proposal: Pick<CalendarVersion, 'businessDays' | 'holidays'>;
  status: 'pending' | 'approved' | 'rejected';
  maker_id: string;
  checker_id: string | null;
  version: number | null;
  created_at: Date;
  created_at_key: string;
  decided_at: Date | null;
}

const columns = '*, created_at::text AS created_at_key';

const toChange = (r: ChangeRow) => ({
  id: r.id,
  status: r.status,
  ...r.proposal,
  makerId: r.maker_id,
  checkerId: r.checker_id,
  version: r.version,
  createdAt: r.created_at.toISOString(),
  decidedAt: r.decided_at?.toISOString() ?? null,
});

const proposalSchema = {
  type: 'object',
  required: ['businessDays', 'holidays'],
  additionalProperties: false,
  properties: { businessDays: versionFields.businessDays, holidays: versionFields.holidays },
} as const;

const changeSchema = {
  type: 'object',
  required: ['id', 'status', 'businessDays', 'holidays', 'makerId', 'checkerId', 'version', 'createdAt', 'decidedAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
    ...proposalSchema.properties,
    makerId: { type: 'string', format: 'uuid' },
    checkerId: { type: ['string', 'null'] },
    version: { type: ['integer', 'null'], description: 'The version its approval created' },
    createdAt: { type: 'string', format: 'date-time' },
    decidedAt: { type: ['string', 'null'], format: 'date-time' },
  },
} as const;

const makers = ['bi.operator'] as const;
const checkers = ['bi.approver'] as const;

/** Business Calendar changes under maker-checker in BI's backend, a BI-only module (spec §7.9). */
/** `peers`: the banks BI sends every version to; absent when this backend exchanges no Business Messages. */
export async function calendarChangeRoutes(app: FastifyInstance, { pool, now, peers }: { pool: pg.Pool; now: () => Date; peers?: PeerDirectory }) {
  app.post<{ Body: ChangeRow['proposal'] }>(
    '/v1/calendar-changes',
    {
      config: { access: makers, module: 'business-calendar' },
      schema: { summary: 'Propose a Business Calendar version (maker)', body: proposalSchema, response: { 201: changeSchema, ...errors } },
    },
    async (request, reply) => {
      const { businessDays, holidays } = request.body;
      const { rows } = await pool.query<ChangeRow>(`INSERT INTO calendar_change (proposal, maker_id) VALUES ($1, $2) RETURNING ${columns}`, [
        { businessDays, holidays },
        request.user!.id,
      ]);
      await audit(pool, request, 'propose-calendar-change', 'allowed', rows[0]!.id);
      return reply.code(201).send(toChange(rows[0]!));
    },
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/calendar-changes',
    {
      config: { access: [...makers, ...checkers, 'bi.supervisor'], module: 'business-calendar' },
      schema: { summary: 'Business Calendar changes, oldest first', querystring: pageQuerySchema, response: { 200: pageSchema(changeSchema), ...errors } },
    },
    async (request) => {
      const { limit, cursor } = request.query;
      const after = cursor ? decodeCursor(cursor, 2) : null;
      const { rows } = await pool
        .query<ChangeRow>(
          `SELECT ${columns} FROM calendar_change
            WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY created_at, id LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, limit + 1],
        )
        .catch(rethrowInvalidCursor(after));
      return toPage(rows, limit, toChange, (r) => [r.created_at_key, r.id]);
    },
  );

  for (const decision of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(
      `/v1/calendar-changes/:id/${decision}`,
      {
        config: { access: checkers, module: 'business-calendar' },
        schema: {
          summary: `${decision === 'approve' ? 'Approve' : 'Reject'} a pending Business Calendar change (checker, never its maker)`,
          params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
          response: { 200: changeSchema, ...errors },
        },
      },
      async (request) => {
        const action = `${decision}-calendar-change`;
        const { rows: found } = await pool.query<ChangeRow>(`SELECT ${columns} FROM calendar_change WHERE id = $1`, [request.params.id]);
        const change = found[0];
        if (!change) throw new Problem(404, 'calendar-change-not-found', 'Business Calendar change not found');
        if (change.maker_id === request.user!.id) {
          await refuse(pool, request, action, change.id, new Problem(403, 'own-calendar-change', 'Nobody decides their own proposal'));
        }
        if (decision === 'approve' && (await pool.query('SELECT 1 FROM app_user WHERE id = $1 AND revoked_at IS NOT NULL', [change.maker_id])).rowCount) {
          await refuse(pool, request, action, change.id, new Problem(409, 'maker-revoked', 'The maker of this change has been revoked'));
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // A version created for a change decided meanwhile is rolled back with the refusal.
          const version = decision === 'approve' ? await createVersion(client, change.proposal, now(), peers?.organizationIds() ?? []) : null;
          const { rows } = await client.query<ChangeRow>(
            `UPDATE calendar_change SET status = $2, checker_id = $3, version = $4, decided_at = now()
              WHERE id = $1 AND status = 'pending' RETURNING ${columns}`,
            [change.id, decision === 'approve' ? 'approved' : 'rejected', request.user!.id, version],
          );
          const decided = rows[0];
          if (!decided) throw new Problem(409, 'calendar-change-decided', 'Business Calendar change already decided');
          await audit(client, request, action, 'allowed', change.id);
          await client.query('COMMIT');
          return toChange(decided);
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
    );
  }
}

/**
 * Turns an approved proposal into the next version. A regular change takes effect on the next business day (spec §7.9),
 * counted from today in WIB with the version in effect today.
 */
async function createVersion(db: pg.PoolClient, proposal: ChangeRow['proposal'], at: Date, banks: string[]): Promise<number> {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['calendar_version']); // one version number per approval
  const held = await heldVersions(db);
  const today = wibDate(at);
  const draft: CalendarVersion = { identifier: 'IDJA', version: (held.at(-1)?.version ?? 0) + 1, effectiveDate: today, timezone: 'Asia/Jakarta', ...proposal };
  const version = { ...draft, effectiveDate: addBusinessDays(versionInEffect(held, today) ?? draft, today, 1) };
  await db.query('INSERT INTO calendar_version (version, calendar) VALUES ($1, $2)', [version.version, version]);
  for (const bank of banks) {
    await enqueueMessage(db, {
      messageType: 'calendar.version',
      recipientOrganizationId: bank,
      correlationId: `calendar.version.${version.version}`,
      schemaVersion: 1,
      payload: { ...version },
    });
  }
  return version.version;
}

/** Stores a version received or fetched from BI. Holding it already is fine; holding different content is an error. */
async function storeVersion(db: pg.Pool | pg.PoolClient, version: CalendarVersion) {
  await db.query('INSERT INTO calendar_version (version, calendar) VALUES ($1, $2) ON CONFLICT DO NOTHING', [version.version, version]);
  const { rows } = await db.query<{ calendar: CalendarVersion }>('SELECT calendar FROM calendar_version WHERE version = $1', [version.version]);
  if (canonicalize(rows[0]!.calendar) !== canonicalize(version)) throw new Error('calendar-version-conflict');
}

/** calendar.version on a bank: stores the version and acknowledges it to BI, its only source (spec §7.9). */
export async function receiveCalendarVersion(db: pg.PoolClient, e: Envelope) {
  if (e.senderOrganizationId !== biOrganizationId) {
    console.error(JSON.stringify({ alert: 'calendar-version-not-from-bi', senderOrganizationId: e.senderOrganizationId }));
    return;
  }
  const version = e.payload as unknown as CalendarVersion;
  await storeVersion(db, version);
  await enqueueMessage(db, {
    messageType: 'calendar.acknowledgement',
    recipientOrganizationId: e.senderOrganizationId,
    correlationId: e.correlationId,
    schemaVersion: 1,
    payload: { version: version.version },
  });
}

/** calendar.acknowledgement on BI: records that the bank holds the version. */
export async function receiveCalendarAcknowledgement(db: pg.PoolClient, e: Envelope) {
  await db.query(
    `INSERT INTO calendar_acknowledgement (version, organization_id)
     SELECT version, $2 FROM calendar_version WHERE version = $1 ON CONFLICT DO NOTHING`,
    [e.payload.version, e.senderOrganizationId],
  );
}

/** One version from BI's peer listener, checked against its schema; throws unless BI answers with it. */
async function fetchVersion(m: Messaging, which: number | 'latest'): Promise<CalendarVersion> {
  const fetched = await peerGet(m, biOrganizationId, `/v1/calendar-versions/${which}`);
  if (fetched.status !== 200) throw new Error(`calendar version fetch: http-${fetched.status}`);
  const version = fetched.body as CalendarVersion;
  if (payloadProblem('calendar.version', 1, version) || (which !== 'latest' && version.version !== which)) throw new Error('calendar version fetch: invalid');
  return version;
}

/**
 * The shared check of a date-dependent Business Message (Trade Proposal, Award, Entitlement; spec §7.9): its
 * `calendarVersion` must be the version in effect on the transaction's business date. A bank first asks BI for its newest
 * version and fetches every version it does not hold, so a version BI has not yet delivered cannot let a superseded one
 * pass. Fails closed: while BI cannot be reached this throws, so the message waits unprocessed and the inbox retries it.
 */
export async function checkCalendarVersion(m: Messaging, { calendarVersion, businessDate }: { calendarVersion: number; businessDate: string }): Promise<'valid' | 'mismatch'> {
  if (m.organizationId !== biOrganizationId) {
    const latest = await fetchVersion(m, 'latest');
    const held = new Set((await heldVersions(m.pool)).map((v) => v.version));
    for (let n = 1; n <= latest.version; n++) {
      if (!held.has(n)) await storeVersion(m.pool, n === latest.version ? latest : await fetchVersion(m, n));
    }
  }
  return versionInEffect(await heldVersions(m.pool), businessDate)?.version === calendarVersion ? 'valid' : 'mismatch';
}
