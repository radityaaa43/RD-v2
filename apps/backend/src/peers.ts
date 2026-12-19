import { X509Certificate, type KeyObject } from 'node:crypto';
import { publicKeyFromBase64url } from './business-message.ts';

/**
 * The peer directory: the approved trust material for every other Organization (spec §8.8, ADR-0019). No shared CA:
 * each peer's mTLS certificates are pinned one by one and its Business Message signing keys are listed by key id.
 * Rotation adds an entry; revocation dates it. Revocation is checked on every request, not only at the TLS handshake.
 */
export interface Peer {
  organizationId: string;
  /** The name people see, from the approved configuration; the id when the entry names none. */
  name: string;
  /** Base URL of the peer's listener for Business Messages, https://host:port. */
  url: string;
  certificates: { pem: string; fingerprint: string; revokedAt: Date | null }[];
  signingKeys: { keyId: string; publicKey: KeyObject; activeFrom: Date; revokedAt: Date | null }[];
}

export interface PeerDirectory {
  get(organizationId: string): Peer | undefined;
  /** Every peer Organization's id. */
  organizationIds(): string[];
  /** The peer that holds this certificate (SHA-256 fingerprint, colon hex), if it is not revoked. */
  byCertificate(fingerprint: string, now: Date): Peer | undefined;
  /** The peer's signing key of this id, if it is active and not revoked. */
  signingKey(organizationId: string, keyId: string, now: Date): KeyObject | undefined;
  /** Every pinned certificate not yet revoked, the trust anchors of the TLS handshake. */
  trustedCertificates(now: Date): string[];
  /** Replaces the whole directory with a newly approved configuration. */
  replace(raw: unknown): void;
}

const live = (revokedAt: Date | null, now: Date) => revokedAt === null || revokedAt > now;

function date(value: unknown, what: string): Date {
  const d = new Date(typeof value === 'string' ? value : NaN);
  if (Number.isNaN(d.getTime())) throw new Error(`${what} must be an ISO date-time`);
  return d;
}

/** Parses peer configuration: an array of { organizationId, name?, url, tlsCertificates: [{ pem, revokedAt? }], signingKeys: [...] }. */
export function parsePeers(raw: unknown): Peer[] {
  if (!Array.isArray(raw)) throw new Error('Peer configuration must be a list of peers');
  const fingerprints = new Set<string>();
  return raw.map((p): Peer => {
    const organizationId = p?.organizationId;
    if (typeof organizationId !== 'string' || !/^[a-z]+$/.test(organizationId)) throw new Error('A peer needs an organizationId');
    if (typeof p.url !== 'string' || !p.url.startsWith('https://')) throw new Error(`Peer ${organizationId} needs an https url`);
    if (!Array.isArray(p.tlsCertificates) || !p.tlsCertificates.length) throw new Error(`Peer ${organizationId} needs a TLS certificate`);
    if (!Array.isArray(p.signingKeys)) throw new Error(`Peer ${organizationId} needs a signingKeys list`);

    const certificates = p.tlsCertificates.map((c: { pem?: unknown; revokedAt?: unknown }) => {
      const fingerprint = new X509Certificate(String(c.pem)).fingerprint256;
      if (fingerprints.has(fingerprint)) throw new Error(`A TLS certificate of ${organizationId} is pinned twice`);
      fingerprints.add(fingerprint);
      return { pem: String(c.pem), fingerprint, revokedAt: c.revokedAt == null ? null : date(c.revokedAt, 'revokedAt') };
    });
    const keyIds = new Set<string>();
    const signingKeys = p.signingKeys.map((k: { keyId?: unknown; publicKey?: unknown; activeFrom?: unknown; revokedAt?: unknown }) => {
      if (typeof k.keyId !== 'string' || !k.keyId) throw new Error(`A signing key of ${organizationId} needs a keyId`);
      if (keyIds.has(k.keyId)) throw new Error(`Duplicate signing key ${k.keyId} of ${organizationId}`);
      keyIds.add(k.keyId);
      const publicKey = publicKeyFromBase64url(String(k.publicKey));
      return {
        keyId: k.keyId,
        publicKey,
        activeFrom: date(k.activeFrom, `activeFrom of ${k.keyId}`),
        revokedAt: k.revokedAt == null ? null : date(k.revokedAt, `revokedAt of ${k.keyId}`),
      };
    });
    const name = typeof p.name === 'string' && p.name ? p.name : organizationId;
    return { organizationId, name, url: p.url.replace(/\/$/, ''), certificates, signingKeys };
  });
}

/**
 * The trust changes from one peer configuration to the next, each one audit event (spec §8.8): a peer added or removed, a
 * certificate pinned, revoked or removed, a signing key added, revoked or removed.
 */
export function peerTrustChanges(before: Peer[], after: Peer[]): { action: string; target: string }[] {
  const changes: { action: string; target: string }[] = [];
  const time = (d: Date | null) => d?.getTime() ?? null;
  for (const peer of after) {
    const old = before.find((p) => p.organizationId === peer.organizationId);
    const at = `peer ${peer.organizationId}`;
    if (!old) {
      changes.push({ action: 'add-peer', target: at });
      continue;
    }
    const compare = <T extends { revokedAt: Date | null }>(kind: string, noun: string, was: T[], now: T[], id: (x: T) => string, added: string) => {
      const change = (action: string, item: T) => changes.push({ action, target: `${at} ${kind} ${id(item)}` });
      for (const item of now) {
        const prior = was.find((w) => id(w) === id(item));
        if (!prior) change(added, item);
        else if (item.revokedAt && time(item.revokedAt) !== time(prior.revokedAt)) change(`revoke-peer-${noun}`, item);
      }
      for (const item of was) if (!now.some((n) => id(n) === id(item))) change(`remove-peer-${noun}`, item);
    };
    compare('certificate', 'certificate', old.certificates, peer.certificates, (c) => c.fingerprint, 'pin-peer-certificate');
    compare('key', 'signing-key', old.signingKeys, peer.signingKeys, (k) => k.keyId, 'add-peer-signing-key');
  }
  for (const old of before) if (!after.some((p) => p.organizationId === old.organizationId)) changes.push({ action: 'remove-peer', target: `peer ${old.organizationId}` });
  return changes;
}

export function createPeerDirectory(raw: unknown): PeerDirectory {
  let peers = parsePeers(raw);
  return {
    get: (id) => peers.find((p) => p.organizationId === id),
    organizationIds: () => peers.map((p) => p.organizationId),
    byCertificate: (fingerprint, now) =>
      peers.find((p) => p.certificates.some((c) => c.fingerprint === fingerprint && live(c.revokedAt, now))),
    signingKey: (id, keyId, now) =>
      peers
        .find((p) => p.organizationId === id)
        ?.signingKeys.find((k) => k.keyId === keyId && k.activeFrom <= now && live(k.revokedAt, now))?.publicKey,
    trustedCertificates: (now) => peers.flatMap((p) => p.certificates.filter((c) => live(c.revokedAt, now)).map((c) => c.pem)),
    replace(next) {
      peers = parsePeers(next);
    },
  };
}
