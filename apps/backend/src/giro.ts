// Booking a movement in Mock RTGS, with its three answers: a confirmation; a MockRtgsRefusal, which booked nothing for
// certain; and any other error, after which the outcome is unknown and the same booking is asked for again.
import type pg from 'pg';
import { MockRtgsConflict, type Confirmation, type MockRtgsAdapter, type MovementRequest } from './mock-rtgs.ts';

/**
 * Books a movement once. Status first: one whose reply was lost is found, never booked twice (spec §7.3). A reference that
 * Mock RTGS holds for another movement raises an incident, and nothing is sent again until it is resolved.
 */
export async function book(pool: pg.Pool, mockRtgs: MockRtgsAdapter, request: MovementRequest): Promise<Confirmation> {
  const key = `${request.type}/${request.reference}`;
  const { rowCount } = await pool.query(`SELECT 1 FROM incident WHERE kind = 'giro-reference-conflict' AND key = $1 AND status <> 'RESOLVED'`, [key]);
  if (rowCount) throw new Error('stopped until the incident on its Mock RTGS reference is resolved');
  try {
    const confirmation = (await mockRtgs.find(request.type, request.reference)) ?? (await mockRtgs.move(request));
    if (confirmation.account !== request.account || confirmation.amount !== request.amount) throw new MockRtgsConflict('the booked movement has another account or amount');
    if (!(await mockRtgs.verify(confirmation))) throw new Error(`the Mock RTGS ${request.type} does not verify`);
    return confirmation;
  } catch (err) {
    if (err instanceof MockRtgsConflict) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO incident (kind, key, detail) VALUES ('giro-reference-conflict', $1, $2) ON CONFLICT (kind, key) WHERE status <> 'RESOLVED' DO NOTHING RETURNING id`,
        [key, { ...request, failure: err.message }],
      );
      if (rows[0]) console.error(JSON.stringify({ event: 'giro-reference-conflict', alert: 'incident', incidentId: rows[0].id }));
    }
    throw err;
  }
}
