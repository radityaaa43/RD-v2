// The local devnet's nodes for S3 tests (spec §11.2), from DEVNET_NODES, which `pnpm devnet:smoke` sets:
// "bi=<Paladin RPC>,<Besu RPC>,<IPFS RPC> bri=..." for every Organization.
if (!process.env.DEVNET_NODES) throw new Error('Run the S3 tests with pnpm devnet:smoke, which sets DEVNET_NODES');

export const devnetNodes = process.env.DEVNET_NODES.split(' ').map((entry) => {
  const [org = '', urls = ''] = entry.split('=');
  const [paladinUrl = '', besuUrl = '', ipfsUrl = ''] = urls.split(',');
  return { org, paladinUrl, besuUrl, ipfsUrl };
});

export function devnetNode(org: string) {
  const node = devnetNodes.find((n) => n.org === org);
  if (!node) throw new Error(`the devnet has no ${org} node`);
  return node;
}
