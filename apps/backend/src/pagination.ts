import type pg from 'pg';
import { Problem } from './problem.ts';

/** Cursor pagination for every list (spec §7.8): `?limit&cursor` in, `{ items, nextCursor }` out. */
export const pageQuerySchema = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    cursor: { type: 'string', description: 'Opaque; the nextCursor of the previous page' },
  },
  additionalProperties: false,
} as const;

export function pageSchema(item: object) {
  return {
    type: 'object',
    required: ['items', 'nextCursor'],
    properties: { items: { type: 'array', items: item }, nextCursor: { type: ['string', 'null'] } },
  } as const;
}

/** The cursor carries the sort key of the last item returned. */
export function encodeCursor(key: string[]): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

export function decodeCursor(cursor: string, length: number): string[] {
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(key) && key.length === length && key.every((k) => typeof k === 'string')) return key;
  } catch {
    // reported below
  }
  throw new Problem(400, 'invalid-cursor', 'Invalid cursor');
}

/** For a keyset query's .catch: a cursor whose values do not parse (SQLSTATE class 22) is the client's error. */
export function rethrowInvalidCursor(after: unknown) {
  return (err: { code?: string }): never => {
    if (after && err.code?.startsWith('22')) throw new Problem(400, 'invalid-cursor', 'Invalid cursor');
    throw err;
  };
}

/** Turns `limit + 1` fetched rows into a page. */
export function toPage<R, T>(rows: R[], limit: number, item: (row: R) => T, key: (row: R) => string[]) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items: items.map(item), nextCursor: rows.length > limit && last ? encodeCursor(key(last)) : null };
}

/**
 * One page of a list sorted by (timestamp, id), the keyset every list but the calendar versions uses. `sql` reads `$1`
 * as the cursor's timestamp (null on the first page), `$2` as its id, `$3` as the row limit and `$4` on as `params`.
 */
export async function keysetPage<R extends pg.QueryResultRow, T = unknown>(
  pool: pg.Pool,
  { limit, cursor }: { limit: number; cursor?: string },
  sql: string,
  item: (row: R) => T,
  key: (row: R) => string[],
  params: unknown[] = [],
) {
  const after = cursor ? decodeCursor(cursor, 2) : null;
  const { rows } = await pool.query<R>(sql, [after?.[0] ?? null, after?.[1] ?? null, limit + 1, ...params]).catch(rethrowInvalidCursor(after));
  return toPage(rows, limit, item, key);
}
