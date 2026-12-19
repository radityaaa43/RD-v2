import { describe, expect, it } from 'vitest';
import { documentCid, fetchVerified } from '../src/ipfs.ts';
import { scriptedIpfs } from './scripted-ipfs.ts';

describe('document CIDs', () => {
  it('match the CID kubo computes for the same bytes', () => {
    // From `ipfs add --cid-version=1` on kubo v0.38.2.
    expect(documentCid(new TextEncoder().encode('{"x":1}'))).toBe('bafkreicqig7r64j56ichqq2t5axwusstley4wzhr6s2kllvp7s3sbemlei');
  });

  it('refuse a document whose bytes do not hash to the CID asked for', async () => {
    const ipfs = scriptedIpfs();
    const cid = await ipfs.add(new TextEncoder().encode('{"x":1}'));
    ipfs.tamper(cid, new TextEncoder().encode('{"x":2}'));

    await expect(fetchVerified(ipfs, cid)).rejects.toThrow('does not match');
  });
});
