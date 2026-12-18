// The IPFS adapter (spec §2.10): this Organization's own node of the private swarm. Only approved, non-confidential
// documents go through it. Tests use test/scripted-ipfs.ts in its place.
import { createHash } from 'node:crypto';

export interface IpfsAdapter {
  /** Adds and pins a document; returns its CID as the node computed it. */
  add(document: Uint8Array): Promise<string>;
  /** The bytes behind a CID, from this node or, through the swarm, from another Organization's. */
  cat(cid: string): Promise<Uint8Array>;
}

// Kubo's default chunk size: a document up to this size is one raw block, so its CID is the hash of its bytes.
const maxDocumentBytes = 262_144;

/**
 * The CIDv1 of a document stored as one raw block (codec raw, sha2-256, base32), as kubo computes it with
 * `cid-version=1`. Lets every Organization verify a document against its CID without trusting the node.
 */
export function documentCid(document: Uint8Array): string {
  if (document.length > maxDocumentBytes) throw new Error(`document over ${maxDocumentBytes} bytes`);
  const digest = createHash('sha256').update(document).digest();
  return `b${base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), digest]))}`;
}

function base32(bytes: Uint8Array): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + alphabet[(value << (5 - bits)) & 31] : out;
}

/** Pins a document and verifies its CID twice: as computed here, and by reading it back from the node. */
export async function pinVerified(ipfs: IpfsAdapter, document: Uint8Array): Promise<string> {
  const expected = documentCid(document);
  const cid = await ipfs.add(document);
  if (cid !== expected) throw new Error(`IPFS returned CID ${cid}, expected ${expected}`);
  await fetchVerified(ipfs, cid);
  return cid;
}

/** The document behind a CID, refused unless its bytes hash to that CID. */
export async function fetchVerified(ipfs: IpfsAdapter, cid: string): Promise<Uint8Array> {
  const document = await ipfs.cat(cid);
  if (document.length > maxDocumentBytes || documentCid(document) !== cid) throw new Error(`document does not match CID ${cid}`);
  return document;
}

export function ipfsAdapter(url: string): IpfsAdapter {
  const rpc = async (path: string, body?: FormData) => {
    const res = await fetch(new URL(path, url), { method: 'POST', body, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`IPFS ${path.split('?')[0]} answered ${res.status}`);
    return res;
  };
  return {
    async add(document) {
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(document)]));
      const res = await rpc('/api/v0/add?cid-version=1&raw-leaves=true&pin=true', form);
      return ((await res.json()) as { Hash: string }).Hash;
    },
    async cat(cid) {
      const res = await rpc(`/api/v0/cat?arg=${encodeURIComponent(cid)}&length=${maxDocumentBytes + 1}`);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
