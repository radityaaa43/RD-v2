// S1: the visibility matrix at the API (#107, spec §8.2, §8.4, §6.5, FR-15, AC-15.1, AC-15.2). The backend, not the screens,
// decides who reads what: every documented read is classified here by the Business Roles that may call it, so a new route
// that widens who sees what fails this test until it is classified.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { businessRoles } from '../src/roles.ts';
import { call, credentials, peerEntry, signed, startPeerStack } from './peer-stack.ts';
import { startStack } from './stack.ts';

type Stack = Awaited<ReturnType<typeof startStack>>;

/** Every documented operation, with path parameters filled in. */
async function documented(stack: Stack) {
  const doc = (await stack.app.inject({ method: 'GET', url: '/v1/openapi.json' })).json();
  return Object.entries(doc.paths as Record<string, Record<string, { requestBody?: unknown }>>).flatMap(([path, item]) =>
    Object.entries(item).map(([method, operation]) => ({ route: `${method.toUpperCase()} ${path}`, method: method.toUpperCase(), path, operation })),
  );
}

/** For each documented read this stack serves, the Business Roles of this Organization the backend does not refuse. */
async function readers(stack: Stack, role: 'bi' | 'bank') {
  const sessions = await Promise.all(businessRoles[role].map(async (r) => [r, await stack.signIn(r)] as const));
  const matrix: Record<string, string[]> = {};
  for (const { route, method, path } of await documented(stack)) {
    if (method !== 'GET' || route === 'GET /v1/openapi.json') continue;
    const url = path.replace(/\{[^}]+\}/g, randomUUID());
    const allowed = [];
    for (const [name, session] of sessions) {
      // 403: refused by Business Role, or a BI-only module on a bank (module-disabled).
      if ((await stack.app.inject({ method: 'GET', url, cookies: session.cookies })).statusCode !== 403) allowed.push(name);
    }
    if (allowed.length > 0) matrix[route] = allowed;
  }
  return matrix;
}

const everyone = { bi: [...businessRoles.bi], bank: [...businessRoles.bank] };
const biBusiness = ['bi.operator', 'bi.approver', 'bi.supervisor'];
const bankBusiness = ['bank.operator', 'bank.approver', 'bank.viewer'];

describe('BI: who reads what (spec §8.4)', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack('bi');
  });
  afterAll(() => stack?.stop());

  it("lets only the BI Supervisor read the notary view and the audit log; a BI Operator or Approver reads BI's own business (AC-15.1)", async () => {
    expect(await readers(stack, 'bi')).toEqual({
      // Public ledger metadata, this Organization's identity and the signed-in User's own session: every role.
      'GET /v1/session': everyone.bi,
      'GET /v1/organization': everyone.bi,
      'GET /v1/organizations': everyone.bi,
      'GET /v1/wallets': everyone.bi,
      'GET /v1/asset-registry': everyone.bi,
      'GET /v1/asset-registry/{instanceId}/terms': everyone.bi,
      'GET /v1/terms-manifests/{cid}': everyone.bi,
      // BI's own business: the Asset Instances it manages, its Products, Series, Auctions, Awards, conversions and RTGS.
      'GET /v1/asset-instances': biBusiness,
      'GET /v1/asset-instances/{id}': biBusiness,
      'GET /v1/products': [...biBusiness, 'bi.issuer-rep'],
      'GET /v1/series': [...biBusiness, 'bi.issuer-rep'],
      'GET /v1/series/{id}': [...biBusiness, 'bi.issuer-rep'],
      'GET /v1/series/{id}/tranches': biBusiness,
      'GET /v1/mint-authorizations': biBusiness,
      'GET /v1/proceeds-sweeps': biBusiness,
      'GET /v1/auctions': biBusiness,
      'GET /v1/auctions/{id}': biBusiness,
      'GET /v1/auctions/{id}/awards': biBusiness,
      'GET /v1/auctions/{id}/bids': biBusiness,
      'GET /v1/primary-awards': biBusiness,
      'GET /v1/coupon-events': biBusiness,
      'GET /v1/coupon-events/schedule': biBusiness,
      'GET /v1/redemption-events': [...biBusiness, 'bi.issuer-rep'],
      // Retirement (spec §5.11): the Issuer Representative approves an SBN Series' Retirement.
      'GET /v1/retirements': [...biBusiness, 'bi.issuer-rep'],
      'GET /v1/retirements/conditions': [...biBusiness, 'bi.issuer-rep'],
      'GET /v1/redemptions': biBusiness,
      'GET /v1/dfabi/balances': biBusiness,
      'GET /v1/conversions': biBusiness,
      'GET /v1/rd/balance': biBusiness,
      'GET /v1/rtgs/accounts': biBusiness,
      'GET /v1/rtgs/entries': biBusiness,
      'GET /v1/calendar-changes': biBusiness,
      'GET /v1/calendar-versions': biBusiness,
      'GET /v1/calendar-versions/current': biBusiness,
      'GET /v1/calendar-versions/{version}': biBusiness,
      // What an approval decision needs, and the policy within the BI Policy Administrator's authority.
      'GET /v1/instructions': [...biBusiness, 'bi.policy-admin'],
      'GET /v1/instructions/{id}': [...biBusiness, 'bi.policy-admin'],
      'GET /v1/rd/conversion-pause': [...biBusiness, 'bi.policy-admin'],
      'GET /v1/dfabi/pauses': [...biBusiness, 'bi.policy-admin'],
      // Per-owner reconciliation detail: the Supervisor only; Operator and Approver see totals, the Policy Administrator no detail (§8.4).
      'GET /v1/reconciliation/runs': [...biBusiness, 'bi.policy-admin'],
      // Mirror correction (spec §9.7): asked for by a BI Operator, checked by a BI Approver, supervised. The plan's per-owner
      // figures go to its maker and the Supervisor; the Approver sees them on the request it decides (§8.4, mirror-correction.test.ts).
      'GET /v1/mirror-corrections': biBusiness,
      'GET /v1/mirror-corrections/plan': ['bi.operator', 'bi.supervisor'],
      // The Recovery Console (spec §9.8): BI's own Settlement Attempts; incidents also for the BI Policy Administrator, who lifts their pauses.
      'GET /v1/settlement-attempts': biBusiness,
      'GET /v1/settlement-attempts/{id}': biBusiness,
      'GET /v1/incidents': [...biBusiness, 'bi.policy-admin'],
      // The startup barrier and lease: BI's operations and supervision, not policy administration or approvals.
      'GET /v1/startup-barrier': ['bi.operator', 'bi.supervisor'],
      'GET /v1/rd/policy': ['bi.supervisor', 'bi.policy-admin'],
      'GET /v1/rd/policy/versions': ['bi.supervisor', 'bi.policy-admin'],
      // The payment queue of every bank; a bank sees its own among its transfers.
      'GET /v1/rd/queue': ['bi.operator', 'bi.approver', 'bi.supervisor'],
      // The modules of the RD hook: who replaces them, who approves it and who supervises.
      'GET /v1/rd/modules': ['bi.approver', 'bi.supervisor', 'bi.policy-admin'],
      'GET /v1/dfabi/policy/changes': ['bi.supervisor', 'bi.policy-admin'],
      'GET /v1/users': ['bi.user-admin'],
      // Every bank's holdings and movements as BI's notary sees them, and the audit log: the BI Supervisor alone.
      'GET /v1/supervision/ledger': ['bi.supervisor'],
      'GET /v1/audit-events': ['bi.supervisor'],
    });
  }, 60_000);
});

describe('a bank: who reads what (spec §6.5)', () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack('bank');
  });
  afterAll(() => stack?.stop());

  it("lets the Bank Viewer/Auditor read its own Organization's activity and audit log, and serves no view of another Organization", async () => {
    expect(await readers(stack, 'bank')).toEqual({
      'GET /v1/session': everyone.bank,
      'GET /v1/organization': everyone.bank,
      'GET /v1/organizations': everyone.bank,
      'GET /v1/wallets': everyone.bank,
      'GET /v1/asset-registry': everyone.bank,
      'GET /v1/asset-registry/{instanceId}/terms': everyone.bank,
      'GET /v1/terms-manifests/{cid}': everyone.bank,
      // The bank's own records, from its own database and node.
      'GET /v1/instructions': bankBusiness,
      'GET /v1/instructions/{id}': bankBusiness,
      'GET /v1/conversions': bankBusiness,
      'GET /v1/rd/balance': bankBusiness,
      'GET /v1/rd/module-notices': bankBusiness,
      'GET /v1/rd/transfers': bankBusiness,
      'GET /v1/rd/transfer-limits': bankBusiness,
      'GET /v1/dfabi/balances': bankBusiness,
      'GET /v1/primary-awards': bankBusiness,
      'GET /v1/secondary-trades': bankBusiness,
      'GET /v1/coupon-events': bankBusiness,
      'GET /v1/redemptions': bankBusiness,
      'GET /v1/auctions': bankBusiness,
      'GET /v1/bids': bankBusiness,
      'GET /v1/calendar-versions': bankBusiness,
      'GET /v1/calendar-versions/current': bankBusiness,
      'GET /v1/calendar-versions/{version}': bankBusiness,
      // The Recovery Console (spec §9.8): the bank's own Settlement Attempts, incidents and reconciliation runs (D4).
      'GET /v1/reconciliation/runs': bankBusiness,
      'GET /v1/settlement-attempts': bankBusiness,
      'GET /v1/settlement-attempts/{id}': bankBusiness,
      'GET /v1/incidents': bankBusiness,
      'GET /v1/users': ['bank.user-admin'],
      'GET /v1/audit-events': ['bank.viewer'],
    });
  }, 60_000);
});

describe('no end user reaches a node or a database (AC-15.1)', () => {
  it('documents no route that passes a raw Paladin RPC call or a query through, on either stack', async () => {
    for (const role of ['bi', 'bank'] as const) {
      const stack = await startStack(role);
      try {
        for (const { route, operation } of await documented(stack)) {
          expect(route).not.toMatch(/rpc|paladin|besu|sql|database/i);
          // A JSON-RPC call carries `jsonrpc` and `params`; a query passed through carries `sql`. (Auction `method` is its pricing method.)
          expect(`${route} ${JSON.stringify(operation.requestBody ?? {})}`).not.toMatch(/"(jsonrpc|params|sql)":/);
        }
      } finally {
        await stack.stop();
      }
    }
  }, 60_000);

  it("serves the browser only its own backend's /v1 API: the frontend proxies nothing else", () => {
    // S4 T7 (b) (s4/isolation.test.ts) proves the frontend pod cannot reach the node either.
    const nginx = readFileSync(new URL('../../frontend/nginx.conf.template', import.meta.url), 'utf8');
    expect([...nginx.matchAll(/location\s+(\S+)/g)].map((m) => m[1])).toEqual(['/v1/', '/']);
    expect(nginx).toContain("connect-src 'self'");
  });
});

describe("BI's backend and the banks' own business (AC-15.2 at S1)", () => {
  it('holds no negotiation between two banks: a Business Message one bank addresses to another is refused and nothing is stored', async () => {
    // S4 (s4/isolation.test.ts) proves BI's backend cannot reach a bank's application database.
    const [biCreds, bri] = [credentials('bi'), credentials('bri')];
    const bi = await startPeerStack('bi', biCreds);
    try {
      await bi.reloadPeers([peerEntry(bri, 'https://127.0.0.1:1')]);
      const negotiation = await call(bi.url, bri, 'POST', '/v1/messages', signed(bri, 'mandiri'));

      expect(negotiation).toMatchObject({ status: 403, body: { type: 'urn:rd-v2:problem:wrong-recipient' } });
      expect((await bi.stack.pool.query('SELECT count(*)::int AS n FROM inbox_message')).rows[0].n).toBe(0);
    } finally {
      await bi.stop();
    }
  });
});
