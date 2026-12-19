// S4 (#111, spec §11.2): what the use cases left behind on the local four-Organization deployment. Run after the use-case
// files (rd, primary-award, secondary, ...): it reads their evidence (s4/evidence/111-*.json) for the amounts they moved.
//   T32-B: no Paladin node holds a prepare-only transaction, from any use case, cancellation, retry, recovery or deployment.
//   AC-N04.2: no Organization's operational logs hold an amount, a Wallet id, a credential or a raw RPC payload (spec §7.7).
//   AC-N02.1 (confidentiality part): every document pinned on any Organization's IPFS node is free of them too.
//   AC-N06.1 (S4 part): every stack runs the images built from this checkout.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { hostNodes, minutes, nodeOf, psql, fourOrganizations } from './api.ts';
import { kindNodeIp, kubectl, namespaceOf, orgs, resource, saveEvidence, type Org } from './orgs.ts';
import { createRequire } from 'node:module';
import type paladinSdk from '@lfdecentralizedtrust/paladin-sdk';

// CommonJS: see src/paladin.ts.
const sdk = createRequire(import.meta.url)('@lfdecentralizedtrust/paladin-sdk') as typeof paladinSdk;

/** Every raw amount the use-case files recorded in their evidence: values of amount-like fields. */
function suiteAmounts() {
  const dir = new URL('./evidence/', import.meta.url);
  const amounts = new Set<string>();
  if (!existsSync(dir)) return amounts;
  const walk = (v: unknown, key = '') => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
    else if (typeof v === 'string' && /amount|nominal|balance/i.test(key) && /^[1-9][0-9]{6,}$/.test(v)) amounts.add(v);
  };
  for (const file of readdirSync(dir).filter((f) => f.startsWith('111-'))) walk(JSON.parse(readFileSync(new URL(file, dir), 'utf8')));
  return amounts;
}

const walletIds = orgs.flatMap((o) => (o === 'bi' ? ['bi.rd.treasury', 'bi.custodian'] : [`${o}.rd.settlement`, `${o}.dfabi.holding`]));

/** What §7.7 forbids in a log line: an amount the suite moved, a Wallet id, a key or credential, a raw RPC payload. */
function forbidden(line: string, amounts: Set<string>, secrets: string[]) {
  const found: string[] = [];
  for (const a of amounts) if (new RegExp(`(^|[^0-9])${a}([^0-9]|$)`).test(line)) found.push(`amount ${a}`);
  for (const w of walletIds) if (line.includes(w)) found.push(`Wallet id ${w}`);
  for (const s of secrets) if (line.includes(s)) found.push('credential');
  if (/-----BEGIN|"jsonrpc"|privateKey|password/i.test(line)) found.push('key, credential or raw RPC payload');
  return found;
}

describe.skipIf(!fourOrganizations)('T32-B: no prepare-only transaction on any Paladin node', () => {
  test.each(orgs)('%s Paladin node holds no prepared transaction, and the use cases did run transactions on it', async (org: Org) => {
    const client = new sdk.default({ url: hostNodes(org).paladin, onError: () => {} });
    const prepared = (await client.ptx.queryPreparedTransactions({ limit: 100 })) as unknown[];
    const transactions = (await client.ptx.queryTransactions({ limit: 1000 })) as { id: string; domain?: string; function?: string }[];
    expect(prepared).toEqual([]);
    expect(transactions.length).toBeGreaterThan(0);
    const byFunction: Record<string, number> = {};
    for (const t of transactions) byFunction[`${t.domain ?? 'public'}:${t.function ?? ''}`] = (byFunction[`${t.domain ?? 'public'}:${t.function ?? ''}`] ?? 0) + 1;
    saveEvidence(`111-t32b-${org}`, { org, prepared, transactions: transactions.length, byFunction });
  });
});

describe.skipIf(!fourOrganizations)("AC-N04.2: every Organization's operational logs are free of the forbidden items of §7.7", () => {
  const amounts = suiteAmounts();

  test.each(orgs)('%s stack logs (backend, frontend; BI also Mock RTGS and Mock D-ETP) hold no amount, Wallet id, credential or raw RPC payload', async (org: Org) => {
    expect(amounts.size, 'run the use-case files first').toBeGreaterThan(0);
    const ns = namespaceOf(org);
    const secrets = [Buffer.from(await kubectl(ns, 'get', 'secret', 'app-db', '-o', 'jsonpath={.data.seed-user-password}'), 'base64').toString()];
    if (org === 'bi') {
      for (const mock of ['mock-rtgs', 'mock-detp']) secrets.push(Buffer.from(await kubectl(ns, 'get', 'secret', mock, '-o', 'jsonpath={.data.token}'), 'base64').toString());
    }
    const workloads = org === 'bi' ? ['backend', 'frontend', 'mock-rtgs', 'mock-detp'] : ['backend', 'frontend'];
    const findings: { workload: string; line: number; found: string[] }[] = [];
    let lines = 0;
    for (const workload of workloads) {
      const log = (await kubectl(ns, 'logs', `deploy/${workload}`, '--all-containers')).split('\n');
      lines += log.length;
      log.forEach((line, i) => {
        const found = forbidden(line, amounts, secrets);
        if (found.length) findings.push({ workload, line: i, found });
      });
    }
    saveEvidence(`111-logs-${org}`, { org, workloads, lines, amounts: amounts.size, findings: findings.slice(0, 50) });
    expect(findings).toEqual([]);
  }, minutes(2));

  test.each(orgs)("%s Paladin node's logs hold no amount and no plaintext Wallet mapping", async (org: Org) => {
    const log = (await kubectl(namespaceOf(org), 'logs', `paladin-${org}-0`, '-c', 'paladin', '--since=24h')).split('\n');
    const findings = log.map((line, i) => ({ line: i, found: forbidden(line, amounts, []), text: line.slice(0, 300) })).filter((f) => f.found.length);
    saveEvidence(`111-paladin-logs-${org}`, { org, lines: log.length, findings: findings.slice(0, 20), total: findings.length });
    expect(findings.map((f) => f.found)).toEqual([]);
  }, minutes(2));
});

describe.skipIf(!fourOrganizations)('AC-N02.1, confidentiality part: no confidential data on the private IPFS swarm', () => {
  test.each(orgs)('every document pinned on %s IPFS node is free of amounts the suite moved and of Wallet ids', async (org: Org) => {
    const amounts = suiteAmounts();
    // The SRBI Denomination (Rp1,000,000,000) is a published term of every SRBI Terms Manifest: a Nominal of exactly one
    // Denomination cannot be told apart from it.
    amounts.delete('1000000000');
    const api = `http://${kindNodeIp()}:${31551 + 100 * orgs.indexOf(org)}/api/v0`;
    const pins = (await (await fetch(`${api}/pin/ls?type=recursive`, { method: 'POST' })).json()) as { Keys: Record<string, unknown> };
    const findings = [];
    for (const cid of Object.keys(pins.Keys ?? {})) {
      const text = await (await fetch(`${api}/cat?arg=${cid}`, { method: 'POST' })).text();
      const found = forbidden(text, amounts, []).filter((f) => !f.startsWith('key'));
      if (found.length) findings.push({ cid, found });
    }
    saveEvidence(`111-ipfs-${org}`, { org, pinned: Object.keys(pins.Keys ?? {}).length, findings });
    expect(Object.keys(pins.Keys ?? {}).length).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, minutes(2));
});

describe.skipIf(!fourOrganizations)('AC-N06.1, S4 part: every stack runs the images built from this checkout', () => {
  test('each Organization namespace runs the backend and frontend images (BI also Mock RTGS and Mock D-ETP) of this source commit', async () => {
    const root = new URL('../../../', import.meta.url).pathname;
    const built = (name: string, dockerfile: string) => {
      const id = execFileSync('docker', ['build', '-q', '--provenance=false', '-f', dockerfile, '.'], { cwd: root, encoding: 'utf8' }).trim();
      return `${name}:${id.slice(7, 19)}`;
    };
    const expected = {
      backend: built('rd-v2-backend', 'apps/backend/Dockerfile'),
      frontend: built('rd-v2-frontend', 'apps/frontend/Dockerfile'),
      'mock-rtgs': built('rd-v2-mock-rtgs', 'services/mock-rtgs/Dockerfile'),
      'mock-detp': built('rd-v2-mock-detp', 'services/mock-detp/Dockerfile'),
    };
    const record = [];
    for (const org of orgs) {
      const names = org === 'bi' ? (['backend', 'frontend', 'mock-rtgs', 'mock-detp'] as const) : (['backend', 'frontend'] as const);
      for (const name of names) {
        const d = await resource<{ spec: { template: { spec: { containers: { image: string }[] } } } }>(namespaceOf(org), 'deployment', name);
        const image = d.spec.template.spec.containers[0]!.image;
        expect(image, `${org}/${name}`).toBe(expected[name]);
        record.push({ org, name, image });
      }
    }
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    saveEvidence('111-provenance-s4', { commit, expected, running: record });
  }, minutes(10));
});

describe.skipIf(!fourOrganizations)('the suite leaves no outstanding test lock', () => {
  test.each(orgs)('every settlement attempt of %s is final and every lock it made is ended, on its own node', async (org: Org) => {
    const rows = (await psql(org, "SELECT coalesce(json_agg(json_build_object('type', operation_type, 'status', status, 'locks', locks)), '[]') FROM settlement_attempt")) || '[]';
    const attempts = JSON.parse(rows) as { type: string; status: string; locks: { noto: string; lockId: string; owner: string }[] }[];
    const open = attempts.filter((a) => !['SETTLED', 'CANCELLED', 'FAILED'].includes(a.status));
    const active = [];
    for (const a of attempts) {
      // A lock is read on the node of its owner's Organization (`name@org`, or this Organization's own).
      for (const l of a.locks ?? []) {
        const owner = (l.owner.split('@')[1] ?? org) as Org;
        if ((await nodeOf(owner).notoLock(l.noto, l.lockId)).active) active.push({ ...l, attempt: a.type, status: a.status });
      }
    }
    saveEvidence(`111-locks-${org}`, { org, attempts: attempts.length, open, active });
    expect(open).toEqual([]);
    expect(active).toEqual([]);
  }, minutes(5));
});
