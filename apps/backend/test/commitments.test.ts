import { AbiCoder, concat, keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import { conversionReferenceCommitment } from '../src/commitments.ts';

const k = (text: string) => keccak256(toUtf8Bytes(text));
const abi = AbiCoder.defaultAbiCoder();

// The EIP-712 encoding written out by hand from the EIP's definitions, apart from the library the backend uses.
function byHand(p: { reference: string; wallet: string; amount: bigint; salt: string }) {
  const domainSeparator = keccak256(
    abi.encode(
      ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
      [
        k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
        k('RD-v2'),
        k('1'),
        1337,
        `0x${k('RD-v2.ConversionReference').slice(-40)}`,
      ],
    ),
  );
  const structHash = keccak256(
    abi.encode(
      ['bytes32', 'uint16', 'bytes32', 'uint8', 'bytes32', 'uint256', 'bytes32'],
      [
        k('ConversionReference(uint16 schemaVersion,string reference,uint8 conversionType,string wallet,uint256 amount,bytes32 salt)'),
        1,
        k(p.reference),
        0,
        k(p.wallet),
        p.amount,
        p.salt,
      ],
    ),
  );
  return keccak256(concat(['0x1901', domainSeparator, structHash]));
}

describe('ConversionReference commitment (spec §2.8)', () => {
  const preimage = { reference: 'CR-6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b', wallet: 'bri.rd.settlement', amount: '1000000000', salt: `0x${'ab'.repeat(32)}` };

  it('is the EIP-712 hash of the typed struct in the RD-v2 domain', () => {
    expect(conversionReferenceCommitment({ ...preimage, conversionType: 'ISSUANCE' })).toBe(byHand({ ...preimage, amount: 1000000000n }));
  });

  it('changes with the Wallet, the amount or the salt', () => {
    const base = conversionReferenceCommitment({ ...preimage, conversionType: 'ISSUANCE' });
    for (const change of [{ wallet: 'mandiri.rd.settlement' }, { amount: '1000000100' }, { salt: `0x${'cd'.repeat(32)}` }]) {
      expect(conversionReferenceCommitment({ ...preimage, ...change, conversionType: 'ISSUANCE' })).not.toBe(base);
    }
  });
});
