// What the S4 use-case suite (#111, spec §11.2) drives: each Organization's deployed stack through its frontend, as its seeded
// Users, plus read-only views for the five perspectives of spec §11.1 (5): each Organization's own Paladin node and a Besu
// observer, reached from the host like the S3 harness. Every run names its own business data after `runId`, so runs never
// meet; RD is one Asset Instance per AssetRegistry, so the first run deploys it and later runs reuse it.
import { execFileSync } from 'node:child_process';
import { expect } from 'vitest';
import { paladinAdapter } from '../src/paladin.ts';
import { frontendUrl, kubectl, namespaceOf, orgs, type Org } from './orgs.ts';

export const runId = `s4${Date.now().toString(36)}`;
export const minutes = (n: number) => n * 60_000;

/** The suite needs all four Organizations: on a devnet with fewer (CI runs two), each file skips with this message. */
export const fourOrganizations = (() => {
  try {
    execFileSync('kubectl', ['--context', 'kind-rd-v2-devnet', 'get', 'namespace', namespaceOf('bca')], { stdio: 'ignore' });
    return true;
  } catch {
    console.warn('S4 use-case suite skipped: it needs all four Organizations (BI, Bank BRI, Bank Mandiri, Bank BCA) deployed by pnpm s4:up');
    return false;
  }
})();

/** An Organization's nodes as the host reaches them (infra/devnet host ports): what the perspectives read. */
export const hostNodes = (org: Org) => {
  const i = orgs.indexOf(org);
  return { paladin: `http://127.0.0.1:${35548 + 100 * i}`, besu: `http://127.0.0.1:${35545 + 100 * i}` };
};
export const nodeOf = (org: Org) => paladinAdapter(hostNodes(org).paladin);

/** One JSON-RPC call to an Organization's Besu node: the Besu observer's view. */
export async function besu<T = unknown>(method: string, params: unknown[] = [], org: Org = 'bca'): Promise<T> {
  const res = await fetch(hostNodes(org).besu, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = (await res.json()) as { result: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** SQL on an Organization's application database (or another of its databases, by pod), through `kubectl exec` (the test's own access, not the backend's). */
export async function psql(org: Org, sql: string, pod = 'postgres-0'): Promise<string> {
  return (await kubectl(namespaceOf(org), 'exec', pod, '--', 'psql', '-U', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql)).trim();
}

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = minutes(10), pollMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${String(JSON.stringify(value)).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

/** A seeded User of an Organization, signed in through its frontend: the session cookie and the CSRF token for writes. */
export interface User {
  org: Org;
  username: string;
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  put(path: string, body: unknown): Promise<Reply>;
}

const passwords = new Map<Org, string>();
async function seedPassword(org: Org) {
  if (!passwords.has(org)) {
    const encoded = await kubectl(namespaceOf(org), 'get', 'secret', 'app-db', '-o', 'jsonpath={.data.seed-user-password}');
    passwords.set(org, Buffer.from(encoded, 'base64').toString());
  }
  return passwords.get(org)!;
}

export async function signIn(org: Org, username: string): Promise<User> {
  const base = frontendUrl(org);
  const res = await fetch(`${base}/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: await seedPassword(org) }),
  });
  if (res.status !== 200) throw new Error(`sign-in of ${org}/${username} failed: ${res.status} ${await res.text()}`);
  // The cookie is Secure; the frontend is plain HTTP on the kind node, so it is sent by hand.
  const sid = /sid=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const { csrfToken } = (await res.json()) as { csrfToken: string };
  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const headers: Record<string, string> = { cookie: `sid=${sid}` };
    if (method !== 'GET') headers['x-csrf-token'] = csrfToken;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  return { org, username, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b) };
}

/** The seeded Users every use case needs, signed in once per test file. */
export async function users() {
  const [biOperator, biApprover, biPolicyAdmin, biIssuer, biSupervisor] = await Promise.all(
    ['bi.operator', 'bi.approver', 'bi.policy-admin', 'bi.issuer-rep', 'bi.supervisor'].map((u) => signIn('bi', u)),
  );
  const bank = async (org: Org) => {
    const [operator, approver, viewer] = await Promise.all(['bank.operator', 'bank.approver', 'bank.viewer'].map((u) => signIn(org, u)));
    return { operator: operator!, approver: approver!, viewer: viewer! };
  };
  const [bri, mandiri, bca] = await Promise.all((['bri', 'mandiri', 'bca'] as const).map(bank));
  return { bi: { operator: biOperator!, approver: biApprover!, policyAdmin: biPolicyAdmin!, issuer: biIssuer!, supervisor: biSupervisor! }, bri: bri!, mandiri: mandiri!, bca: bca! };
}
export type Users = Awaited<ReturnType<typeof users>>;

/** A maker's Instruction and its checker's approval (spec §6.5); returns the Instruction. */
export async function instructed(maker: User, checker: User, operation: string, payload: object) {
  const made = await maker.post('/v1/instructions', { operation, payload });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const approved = await checker.post(`/v1/instructions/${made.body.id}/approve`);
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return made.body as { id: string };
}
