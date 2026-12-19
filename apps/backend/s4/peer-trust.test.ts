// S4 (#111, spec §7.2, §8.8, ADR-0019): per-peer trust on the local four-Organization deployment (AC-N04.1). Bank BCA's
// Business Message signing key and mTLS certificate are revoked, then rotated, at every other Organization, with no shared CA.
// Trust changes are approved out of band, so each one here replaces an Organization's peer file (ConfigMap `peers`) and
// sends SIGHUP to its backend, which audits the reload and each change. Probes run from inside Bank BCA's backend pod, where
// its own identity lives: a signed probe with an empty payload answers 400 (invalid payload: past the signature check) when the
// key is trusted and 401 when it is not;
// a GET of an unknown message answers 404 once the mTLS handshake is admitted. afterAll restores every peer file, Bank BCA's
// Secret and its backend, so the deployment ends as it started.
import { execFileSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, randomUUID, X509Certificate, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { signEnvelope } from '../src/business-message.ts';
import { fourOrganizations, minutes, psql, runId, until } from './api.ts';
import { kubectl, namespaceOf, peerUrl, saveEvidence, type Org } from './orgs.ts';

interface PeerEntry {
  organizationId: string;
  tlsCertificates: { pem: string; revokedAt?: string }[];
  signingKeys: { keyId: string; publicKey: string; activeFrom: string; revokedAt?: string }[];
}
interface Answer {
  ok: boolean;
  status?: number;
  body?: string;
  error?: string;
}
/** Every Organization that trusts Bank BCA's backend. */
const listeners = ['bi', 'bri', 'mandiri'] as const;

const peersOf = async (org: Org) => JSON.parse(await kubectl(namespaceOf(org), 'get', 'configmap', 'peers', '-o', 'jsonpath={.data.peers\\.json}')) as PeerEntry[];
const auditSince = async (org: Org, at: string) =>
  JSON.parse(
    await psql(org, `SELECT coalesce(json_agg(json_build_object('action', action, 'outcome', outcome, 'target', target) ORDER BY at), '[]') FROM audit_event WHERE at >= '${at}' AND action LIKE '%peer%'`),
  ) as { action: string; outcome: string; target: string }[];

/** Replaces an Organization's peer file, waits until its backend's volume shows it, sends SIGHUP; the audit rows of the reload. */
async function applyPeers(org: Org, file: PeerEntry[]) {
  const text = JSON.stringify(file, null, 2);
  const ns = namespaceOf(org);
  await kubectl(ns, 'patch', 'configmap', 'peers', '--type', 'merge', '-p', JSON.stringify({ data: { 'peers.json': text } }));
  await until(() => kubectl(ns, 'exec', 'deploy/backend', '--', 'cat', '/etc/rd-v2/peers/peers.json'), (mounted) => mounted === text, minutes(3), 3000);
  const at = await psql(org, 'SELECT now()');
  await kubectl(ns, 'exec', 'deploy/backend', '--', 'kill', '-HUP', '1');
  return until(() => auditSince(org, at), (rows) => rows.some((r) => r.action === 'reload-peers'), minutes(1), 1000);
}

/** A call from inside Bank BCA's backend pod, with its own mTLS identity or the one given. */
async function fromBca(url: string, { body, identity }: { body?: unknown; identity?: { key: string; cert: string } } = {}): Promise<Answer> {
  const script = `const fs = require('node:fs');
    const id = ${JSON.stringify(identity ?? null)};
    const file = (n) => fs.readFileSync('/etc/rd-v2/peer-identity/' + n, 'utf8');
    const body = ${JSON.stringify(body === undefined ? null : JSON.stringify(body))};
    const req = require('node:https').request(${JSON.stringify(url)}, { method: body ? 'POST' : 'GET', key: id ? id.key : file('tls.key'), cert: id ? id.cert : file('tls.crt'),
      rejectUnauthorized: false, timeout: 4000, headers: body ? { 'content-type': 'application/json' } : {} }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)).on('end', () => console.log(JSON.stringify({ ok: true, status: r.statusCode, body: b })));
    });
    req.on('timeout', function () { this.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })); })
      .on('error', (e) => console.log(JSON.stringify({ ok: false, error: e.name + ' ' + (e.code ?? '') })));
    if (body) req.write(body);
    req.end();`;
  return JSON.parse(await kubectl(namespaceOf('bca'), 'exec', 'deploy/backend', '--', 'node', '-e', script)) as Answer;
}
const probe = (to: Org, keyId: string, key: KeyObject) =>
  fromBca(`${peerUrl(to)}/v1/messages`, {
    body: signEnvelope(
      { messageId: randomUUID(), messageType: 'test.ping', senderOrganizationId: 'bca', recipientOrganizationId: to, correlationId: randomUUID(), timestamp: new Date().toISOString(), schemaVersion: 1, payload: {}, keyId, signatureProfile: 'ed25519-jcs-v1' },
      key,
    ),
  });
const handshake = (to: Org, identity?: { key: string; cert: string }) => fromBca(`${peerUrl(to)}/v1/messages/${randomUUID()}`, { identity });
const problemType = (a: Answer) => (a.body ? (JSON.parse(a.body) as { type?: string }).type : undefined);

/** Deletes Bank BCA's backend pod and waits for its replacement, which reads Secret peer-identity afresh. */
async function restartBcaBackend() {
  const ns = namespaceOf('bca');
  const pods = () => kubectl(ns, 'get', 'pod', '-l', 'app.kubernetes.io/name=backend', '-o', 'jsonpath={range .items[*]}{.metadata.name} {.status.containerStatuses[0].ready}{"\\n"}{end}');
  const before = (await pods()).trim().split(' ')[0]!;
  await kubectl(ns, 'delete', 'pod', before, '--wait=false');
  await until(async () => (await pods()).trim(), (p) => p.split('\n').length === 1 && !p.startsWith(before) && p.endsWith(' true'), minutes(5));
}

describe.skipIf(!fourOrganizations)("AC-N04.1: Bank BCA's Business Message key and mTLS certificate revoke and rotate per peer, with no shared CA", () => {
  const original = {} as Record<(typeof listeners)[number], PeerEntry[]>;
  let secret: Record<string, string>;
  let oldKey: KeyObject;
  let oldIdentity: { key: string; cert: string };
  const evidence: Record<string, unknown> = { ticket: 111, runId };

  beforeAll(async () => {
    for (const org of listeners) original[org] = await peersOf(org);
    secret = JSON.parse(await kubectl(namespaceOf('bca'), 'get', 'secret', 'peer-identity', '-o', 'jsonpath={.data}')) as Record<string, string>;
    const decoded = (k: string) => Buffer.from(secret[k]!, 'base64').toString('utf8');
    oldKey = createPrivateKey(decoded('message.key'));
    oldIdentity = { key: decoded('tls.key'), cert: decoded('tls.crt') };
  }, minutes(2));

  afterAll(async () => {
    for (const org of listeners) if (original[org]) await applyPeers(org, original[org]);
    if (secret) {
      const current = JSON.parse(await kubectl(namespaceOf('bca'), 'get', 'secret', 'peer-identity', '-o', 'jsonpath={.data}')) as Record<string, string>;
      if (JSON.stringify(current) !== JSON.stringify(secret)) {
        await kubectl(namespaceOf('bca'), 'patch', 'secret', 'peer-identity', '--type', 'merge', '-p', JSON.stringify({ data: secret }));
        await restartBcaBackend();
      }
    }
    saveEvidence('111-peer-trust', evidence);
  }, minutes(15));

  test("Bank BRI revokes Bank BCA's signing key, then its certificate: each is refused from then on, BI is unaffected, and each change is audited", async () => {
    expect(await handshake('bri')).toMatchObject({ ok: true, status: 404 });
    const trusted = await probe('bri', 'bca.message.1', oldKey);
    expect(trusted.status).toBe(400);
    expect(problemType(trusted)).toMatch(/invalid-payload/);

    const now = () => new Date().toISOString();
    const keyRevoked = original.bri.map((p) => (p.organizationId === 'bca' ? { ...p, signingKeys: p.signingKeys.map((k) => ({ ...k, revokedAt: now() })) } : p));
    const keyAudit = await applyPeers('bri', keyRevoked);
    const refusedKey = await probe('bri', 'bca.message.1', oldKey);
    expect(refusedKey.status).toBe(401);
    expect(problemType(refusedKey)).toMatch(/invalid-signature/);
    expect(await handshake('bri')).toMatchObject({ ok: true, status: 404 }); // the certificate is still trusted

    const certRevoked = keyRevoked.map((p) => (p.organizationId === 'bca' ? { ...p, tlsCertificates: p.tlsCertificates.map((c) => ({ ...c, revokedAt: now() })) } : p));
    const certAudit = await applyPeers('bri', certRevoked);
    const refusedCert = await handshake('bri');
    expect(refusedCert.ok, JSON.stringify(refusedCert)).toBe(false);
    // Only Bank BRI changed its trust: BI still admits Bank BCA's backend and key.
    expect(await handshake('bi')).toMatchObject({ ok: true, status: 404 });
    expect((await probe('bi', 'bca.message.1', oldKey)).status).toBe(400);

    expect(keyAudit.map((r) => r.action)).toEqual(['reload-peers', 'revoke-peer-signing-key']);
    expect(certAudit.map((r) => r.action)).toEqual(['reload-peers', 'revoke-peer-certificate']);
    evidence.revocation = { keyAudit, certAudit, refusedKey, refusedCert };
  }, minutes(10));

  test("Bank BCA rotates its certificate and its signing key at every peer: the new ones are admitted, the old ones refused; each certificate is self-signed", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-v2-s4-'));
    let identity: { key: string; cert: string };
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=bca-backend', '-addext', `subjectAltName=DNS:backend.${namespaceOf('bca')}.svc.cluster.local`, '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt')], { stdio: 'ignore' });
      identity = { key: readFileSync(join(dir, 'tls.key'), 'utf8'), cert: readFileSync(join(dir, 'tls.crt'), 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // No shared CA: each certificate is its own issuer, the old as the new.
    for (const pem of [identity.cert, oldIdentity.cert]) {
      const cert = new X509Certificate(pem);
      expect(cert.issuer).toBe(cert.subject);
      expect(cert.checkIssued(cert)).toBe(true);
    }
    const { privateKey: newKey, publicKey } = generateKeyPairSync('ed25519');
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');

    // Every peer pins the new certificate and adds key bca.message.2 next to the old ones; then the old ones are revoked.
    const rotated = (file: PeerEntry[]) =>
      file.map((p) => {
        if (p.organizationId !== 'bca') return p;
        const at = new Date().toISOString();
        return {
          ...p,
          tlsCertificates: [...p.tlsCertificates.map((c) => ({ ...c, revokedAt: at })), { pem: identity.cert }],
          signingKeys: [...p.signingKeys.map((k) => ({ ...k, revokedAt: at })), { keyId: 'bca.message.2', publicKey: raw, activeFrom: at }],
        };
      });
    const audits: Record<string, unknown> = {};
    for (const org of listeners) audits[org] = await applyPeers(org, rotated(original[org]));
    await kubectl(namespaceOf('bca'), 'patch', 'secret', 'peer-identity', '--type', 'merge', '-p', JSON.stringify({ data: { 'tls.key': Buffer.from(identity.key).toString('base64'), 'tls.crt': Buffer.from(identity.cert).toString('base64') } }));
    await restartBcaBackend();

    const answers: Record<string, unknown> = {};
    for (const org of listeners) {
      const admitted = await handshake(org);
      expect(admitted, org).toMatchObject({ ok: true, status: 404 });
      const newSigned = await probe(org, 'bca.message.2', newKey);
      expect(newSigned.status, org).toBe(400);
      const oldSigned = await probe(org, 'bca.message.1', oldKey);
      expect(oldSigned.status, org).toBe(401);
      const oldCert = await handshake(org, oldIdentity);
      expect(oldCert.ok, `${org} ${JSON.stringify(oldCert)}`).toBe(false);
      answers[org] = { admitted, newSigned: newSigned.status, oldSigned: oldSigned.status, oldCert };
    }
    for (const org of ['bi', 'mandiri'] as const) {
      expect((audits[org] as { action: string }[]).map((r) => r.action).sort()).toEqual(['add-peer-signing-key', 'pin-peer-certificate', 'reload-peers', 'revoke-peer-certificate', 'revoke-peer-signing-key']);
    }
    evidence.rotation = { audits, answers, newCertificate: new X509Certificate(identity.cert).fingerprint256 };
  }, minutes(20));
});
