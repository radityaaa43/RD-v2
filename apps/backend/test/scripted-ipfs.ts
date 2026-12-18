import { documentCid, type IpfsAdapter } from '../src/ipfs.ts';

/** Stands in for an Organization's IPFS node in S1 tests: documents shared by every adapter made from one swarm. */
export function scriptedIpfs(swarm = new Map<string, Uint8Array>()): IpfsAdapter & { tamper(cid: string, bytes: Uint8Array): void } {
  return {
    async add(document) {
      const cid = documentCid(document);
      swarm.set(cid, document);
      return cid;
    },
    async cat(cid) {
      const document = swarm.get(cid);
      if (!document) throw new Error(`IPFS cat ${cid}: not found (scripted)`);
      return document;
    },
    tamper: (cid, bytes) => swarm.set(cid, bytes),
  };
}
