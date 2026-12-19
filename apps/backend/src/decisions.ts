// The maker-checker rule every decision keeps (spec §6.5), whatever record it decides. That a record is decided once is kept
// where it is written: its UPDATE names the status it leaves.
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { refuse } from './audit.ts';
import { Problem } from './problem.ts';

/**
 * Refuses, with an audit record, a decision by the record's maker or by someone who already decided it (`deciders`), and the
 * approval of what a since revoked User submitted; that can still be rejected.
 */
export async function assertMayDecide(
  db: pg.Pool,
  request: FastifyRequest,
  action: string,
  target: string,
  { maker, deciders = [], approves }: { maker: string | null; deciders?: (string | null)[]; approves: boolean },
) {
  if ([maker, ...deciders].includes(request.user!.id)) await refuse(db, request, action, target, new Problem(403, 'own-instruction', 'Nobody decides their own submission'));
  if (approves && (await db.query('SELECT 1 FROM app_user WHERE id = $1 AND revoked_at IS NOT NULL', [maker])).rowCount) {
    await refuse(db, request, action, target, new Problem(409, 'maker-revoked', 'The maker of this submission has been revoked'));
  }
}
