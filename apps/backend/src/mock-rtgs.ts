// The Mock RTGS adapter (spec §3.5): the only code in BI's backend that calls Mock RTGS. It speaks Mock RTGS's API contract
// (services/mock-rtgs), so a real RTGS can replace the mock behind this interface.
import type { FastifyInstance } from 'fastify';
import { pageQuerySchema, pageSchema } from './pagination.ts';
import { errorResponses, Problem } from './problem.ts';

export type MovementType = 'debit' | 'credit' | 'reversal';

/** A debit, credit or reversal against BI's RD technical account, keyed by Conversion Reference and type (spec §7.3). */
export interface MovementRequest {
  reference: string;
  type: MovementType;
  account: string;
  /** Raw ledger units, decimal string, whole sen. */
  amount: string;
}

/** What Mock RTGS booked for one Conversion Reference and type. */
export interface Confirmation extends MovementRequest {
  confirmationId: string;
  confirmedAt: string;
}

export interface RtgsAccount {
  id: string;
  name: string;
  kind: 'giro' | 'rd-technical' | 'government' | 'monetary-operations';
  balance: string;
}

export interface RtgsEntry {
  id: string;
  at: string;
  reference: string;
  type: MovementType;
  account: string;
  /** Signed: negative when the account is debited. */
  amount: string;
  balanceAfter: string;
}

export interface MockRtgsAdapter {
  /** Books the movement once; a retry with the same reference and type answers the original confirmation. */
  move(request: MovementRequest): Promise<Confirmation>;
  /** The confirmation booked for a reference and type, or null: the status query before a retry. */
  find(type: MovementType, reference: string): Promise<Confirmation | null>;
  /** Whether Mock RTGS itself holds exactly this confirmation, read apart from the call that produced it. */
  verify(confirmation: Confirmation): Promise<boolean>;
  accounts(): Promise<RtgsAccount[]>;
  entries(limit: number, cursor?: string): Promise<{ items: RtgsEntry[]; nextCursor: string | null }>;
}

/** The answers that are certain: nothing was booked. */
const refusals = ['insufficient-funds', 'account-not-found', 'outside-service-hours'];
/** The reference is taken by another movement, or a reversal does not match its debit: for people to look into. */
const conflicts = ['reference-reused', 'reversal-mismatch'];
/** A request without an answer by then has an unknown outcome. */
const timeoutMs = 10_000;

/** Mock RTGS answered and refused: nothing was booked. Not a lost reply, which is never read as a refusal. */
export class MockRtgsRefusal extends Error {
  /** The Problem Details type, such as `urn:rd-v2:problem:insufficient-funds`. */
  readonly problemType: string;

  constructor(message: string, problemType: string) {
    super(message);
    this.name = 'MockRtgsRefusal';
    this.problemType = problemType;
  }
}

/** Mock RTGS holds something else under this reference. */
export class MockRtgsConflict extends Error {}

export function mockRtgsAdapter(url: string, token: string, requestTimeoutMs = timeoutMs): MockRtgsAdapter {
  const call = async <T>(path: string, init: { method?: string; body?: object } = {}): Promise<T | null> => {
    const res = await fetch(new URL(path, url), {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(init.body && { 'content-type': 'application/json' }) },
      body: init.body && JSON.stringify(init.body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    // Only the status and problem type leave the adapter, never a response body that could carry account data.
    if (!res.ok) {
      const type = ((await res.json().catch(() => ({}))) as { type?: string }).type ?? '';
      const slug = type.replace(/^urn:rd-v2:problem:/, '');
      if (slug === 'movement-not-found') return null;
      const answer = `${init.method ?? 'GET'} ${path.split('?')[0]}: ${res.status} ${type}`;
      if (refusals.includes(slug)) throw new MockRtgsRefusal(`Mock RTGS refused ${answer}`, type);
      if (conflicts.includes(slug)) throw new MockRtgsConflict(`Mock RTGS refused ${answer}`);
      throw new Error(`Mock RTGS gave no certain answer to ${answer}`); // such as 401, 408, 429 or 5xx
    }
    return (await res.json()) as T;
  };

  const find = (type: MovementType, reference: string) =>
    call<Confirmation>(`/v1/movements/${type}/${encodeURIComponent(reference)}`);

  return {
    move: async (request) => (await call<Confirmation>('/v1/movements', { method: 'POST', body: request }))!,
    find,
    async verify(confirmation) {
      const booked = await find(confirmation.type, confirmation.reference);
      return (
        booked !== null &&
        booked.confirmationId === confirmation.confirmationId &&
        booked.account === confirmation.account &&
        booked.amount === confirmation.amount
      );
    },
    accounts: async () => (await call<RtgsAccount[]>('/v1/accounts'))!,
    entries: async (limit, cursor) =>
      (await call<{ items: RtgsEntry[]; nextCursor: string | null }>(
        `/v1/entries?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      ))!,
  };
}

const accountSchema = {
  type: 'object',
  required: ['id', 'name', 'kind', 'balance'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    kind: { type: 'string', enum: ['giro', 'rd-technical', 'government', 'monetary-operations'] },
    balance: { type: 'string', description: 'Raw ledger units (scale 4), decimal string' },
  },
} as const;

const entrySchema = {
  type: 'object',
  required: ['id', 'at', 'reference', 'type', 'account', 'amount', 'balanceAfter'],
  properties: {
    id: { type: 'string' },
    at: { type: 'string', format: 'date-time' },
    reference: { type: 'string', description: 'Conversion Reference' },
    type: { type: 'string', enum: ['debit', 'credit', 'reversal'] },
    account: { type: 'string' },
    amount: { type: 'string', description: 'Signed raw ledger units: negative when the account is debited' },
    balanceAfter: { type: 'string' },
  },
} as const;

/** Mock RTGS account balances and entries for BI roles, a BI-only module (spec §3.1); banks never reach Mock RTGS. */
export async function rtgsRoutes(app: FastifyInstance, { mockRtgs }: { mockRtgs?: MockRtgsAdapter }) {
  const access = ['bi.operator', 'bi.approver', 'bi.supervisor'] as const;
  const adapter = () => {
    if (!mockRtgs) throw new Problem(503, 'mock-rtgs-not-configured', 'Mock RTGS is not configured');
    return mockRtgs;
  };

  app.get(
    '/v1/rtgs/accounts',
    {
      config: { access, module: 'mock-rtgs' },
      schema: { summary: 'Mock RTGS accounts and balances (BI only)', response: { 200: { type: 'array', items: accountSchema }, ...errorResponses } },
    },
    async () => adapter().accounts(),
  );

  app.get<{ Querystring: { limit: number; cursor?: string } }>(
    '/v1/rtgs/entries',
    {
      config: { access, module: 'mock-rtgs' },
      schema: {
        summary: 'Mock RTGS entries, oldest first (BI only)',
        querystring: pageQuerySchema,
        response: { 200: pageSchema(entrySchema), ...errorResponses },
      },
    },
    async (request) => adapter().entries(request.query.limit, request.query.cursor),
  );
}
