// What every S4 test (spec §11.2, ADR-0022) needs from the local four-Organization deployment (infra/s4/s4.sh): the
// Organizations' namespaces, kubectl on the devnet's own context, and calls made from inside a pod, where NetworkPolicy
// applies. Run them with `pnpm s4:smoke` after `pnpm s4:up`.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

export const orgs = ['bi', 'bri', 'mandiri', 'bca'] as const;
export type Org = (typeof orgs)[number];
/** An Organization's namespace: its stack (infra/s4) and its Besu, Paladin and IPFS node (infra/devnet). */
export const namespaceOf = (org: Org) => `rd-v2-${org}`;
export const others = (org: Org) => orgs.filter((o) => o !== org);

/** An Organization's devnet nodes, by in-cluster URL. */
export const nodeUrls = (org: Org) => ({
  paladin: `http://paladin-${org}.${namespaceOf(org)}.svc.cluster.local:8548`,
  besu: `http://besu-${org}.${namespaceOf(org)}.svc.cluster.local:8545`,
  ipfs: `http://ipfs-${org}.${namespaceOf(org)}.svc.cluster.local:5001`,
});

/** An Organization's backend's Business Message listener (spec §7.2). */
export const peerUrl = (org: Org) => `https://backend.${namespaceOf(org)}.svc.cluster.local:8443`;

/** Every workload of an Organization's namespace: its stack, then its nodes and its Paladin operator. */
export const workloadsOf = (org: Org) =>
  [
    ...(org === 'bi' ? ['backend', 'frontend', 'mock-detp', 'mock-detp-db', 'mock-rtgs', 'mock-rtgs-db', 'postgres'] : ['backend', 'frontend', 'postgres']),
    `besu-${org}`,
    `ipfs-${org}`,
    `paladin-${org}`,
    'paladin-operator',
  ].sort();

const run = promisify(execFile);

/** kubectl on the devnet's own context, never the current context (CODING_STANDARDS.md). */
export async function kubectl(namespace: string, ...args: string[]): Promise<string> {
  return (await run('kubectl', ['--context', 'kind-rd-v2-devnet', '-n', namespace, ...args], { maxBuffer: 64 << 20 })).stdout;
}

export async function resource<T>(namespace: string, ...args: string[]): Promise<T> {
  return JSON.parse(await kubectl(namespace, 'get', ...args, '-o', 'json')) as T;
}

export interface Answer {
  ok: boolean;
  status?: number;
  body?: string;
  error?: string;
}

/** Calls `url` from inside a backend pod (Node's fetch): POST with `body` when given. A dropped connection times out. */
export async function fromBackend(namespace: string, url: string, body?: unknown): Promise<Answer> {
  const script = `fetch(${JSON.stringify(url)}, { method: ${body ? "'POST'" : "'GET'"}, headers: { 'content-type': 'application/json' },
    body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'}, signal: AbortSignal.timeout(4000) })
    .then(async (r) => console.log(JSON.stringify({ ok: true, status: r.status, body: await r.text() })))
    .catch((e) => console.log(JSON.stringify({ ok: false, error: e.name + ' ' + (e.cause?.code ?? '') })))`;
  return JSON.parse(await kubectl(namespace, 'exec', 'deploy/backend', '--', 'node', '-e', script)) as Answer;
}

/**
 * GETs `url` over mTLS from inside a backend pod, presenting that backend's own Business Message certificate. The listener's
 * own certificate is not checked here: only whether it admits this backend.
 */
export async function fromBackendPeer(namespace: string, url: string): Promise<Answer> {
  const script = `const { readFileSync } = require('node:fs');
    const file = (name) => readFileSync('/etc/rd-v2/peer-identity/' + name);
    require('node:https').get(${JSON.stringify(url)}, { key: file('tls.key'), cert: file('tls.crt'), rejectUnauthorized: false, timeout: 4000 }, (r) => {
      let body = ''; r.on('data', (c) => (body += c)).on('end', () => console.log(JSON.stringify({ ok: true, status: r.statusCode, body })));
    }).on('timeout', function () { this.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })); })
      .on('error', (e) => console.log(JSON.stringify({ ok: false, error: e.name + ' ' + (e.code ?? '') })))`;
  return JSON.parse(await kubectl(namespace, 'exec', 'deploy/backend', '--', 'node', '-e', script)) as Answer;
}

/**
 * Calls `url` with curl from an Organization's Paladin node (container paladin): POST with `body` when given. `exit` is
 * curl's exit code; 28 is a connection that timed out, which is what NetworkPolicy's refusal looks like.
 */
export async function fromPaladin(org: Org, url: string, body?: unknown): Promise<Answer & { exit: number }> {
  const post = body ? ['-H', 'content-type: application/json', '-d', JSON.stringify(body)] : [];
  try {
    const out = await kubectl(namespaceOf(org), 'exec', `paladin-${org}-0`, '-c', 'paladin', '--', 'curl', '-sk', '--connect-timeout', '4', '-m', '6', ...post, url);
    return { ok: true, body: out, exit: 0 };
  } catch (err) {
    return { ok: false, exit: (err as { code?: number }).code ?? -1, error: (err as { stderr?: string }).stderr?.trim() };
  }
}

/** POSTs a JSON body to `url` from a pod that has only busybox wget (the frontend's nginx, the IPFS nodes). */
export async function fromWget(namespace: string, pod: string, url: string, body: unknown): Promise<Answer> {
  try {
    const out = await kubectl(namespace, 'exec', pod, '--', 'wget', '-q', '-T', '4', '-O', '-', '--header', 'content-type: application/json', '--post-data', JSON.stringify(body), url);
    return { ok: true, body: out };
  } catch (err) {
    return { ok: false, error: (err as { stderr?: string }).stderr?.trim() };
  }
}

export const rpc = (method: string, params: unknown[] = []) => ({ jsonrpc: '2.0', id: 1, method, params });
export const resultOf = (answer: Answer) => (JSON.parse(answer.body ?? '{}') as { result?: unknown }).result;

/** The kind node's address on Docker network kind, where the frontends' NodePorts are. */
export const kindNodeIp = () =>
  execFileSync('docker', ['inspect', '-f', '{{.NetworkSettings.Networks.kind.IPAddress}}', 'rd-v2-devnet-control-plane'], { encoding: 'utf8' }).trim();
export const frontendUrl = (org: Org) => `http://${kindNodeIp()}:${31580 + 100 * orgs.indexOf(org)}`;

/** Writes a test's evidence to s4/evidence/<name>.json (not committed; results cite it). */
export function saveEvidence(name: string, evidence: unknown) {
  const dir = new URL('./evidence/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(`${name}.json`, dir), `${JSON.stringify(evidence, null, 2)}\n`);
}
