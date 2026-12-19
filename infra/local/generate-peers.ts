// Development trust material for the local BI and Bank BRI stacks to exchange Business Messages (spec §7.2, §8.8,
// ADR-0019): per Organization a self-signed mTLS certificate, an Ed25519 Business Message signing key and a peer file
// that pins the other's certificate and public key. No shared CA. Output: infra/local/peers/<org>/ (gitignored).
// Idempotent: an Organization that already has its material keeps it, so `pnpm stack:up` can run this every time.
// Local development only: these keys never leave the machine and are never used outside the local stacks.
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

/** The demo pair: each Organization's backend service and peer listener port in infra/local/compose.yaml. */
const organizations = [
  { id: 'bi', url: 'https://bi-backend:8443' },
  { id: 'bri', url: 'https://bri-backend:8443' },
];
const out = new URL('./peers/', import.meta.url);
const file = (org: string, name: string) => new URL(`${org}/${name}`, out);

for (const { id } of organizations) {
  if (existsSync(file(id, 'message.key'))) continue;
  mkdirSync(new URL(`${id}/`, out), { recursive: true });
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '365', '-subj', `/CN=${id}-backend`,
    '-addext', `subjectAltName=DNS:${id}-backend`, '-keyout', file(id, 'tls.key').pathname, '-out', file(id, 'tls.crt').pathname,
  ], { stdio: 'ignore' });
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(file(id, 'message.key'), privateKey.export({ format: 'pem', type: 'pkcs8' }));
  // Readable by the container's `node` user whatever its uid: development keys of the local stacks only.
  for (const name of ['tls.key', 'tls.crt', 'message.key']) chmodSync(file(id, name), 0o644);
  console.log(`generated ${id}: tls.key, tls.crt, message.key`);
}

// Each peer file lists every other Organization: rewritten every run, from the material above.
for (const self of organizations) {
  const peers = organizations
    .filter((o) => o.id !== self.id)
    .map((o) => ({
      organizationId: o.id,
      // The name people see, from the Organization's approved configuration.
      name: JSON.parse(readFileSync(new URL(`./organizations/${o.id}.json`, import.meta.url), 'utf8')).name,
      url: o.url,
      tlsCertificates: [{ pem: readFileSync(file(o.id, 'tls.crt'), 'utf8') }],
      signingKeys: [
        {
          keyId: `${o.id}.message.1`,
          publicKey: createPublicKey(readFileSync(file(o.id, 'message.key'))).export({ format: 'jwk' }).x,
          activeFrom: '2026-01-01T00:00:00Z',
        },
      ],
    }));
  writeFileSync(file(self.id, 'peers.json'), `${JSON.stringify(peers, null, 2)}\n`);
}
