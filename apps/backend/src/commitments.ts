// Commitments (spec §2.8, ADR-0018): unsigned EIP-712 hashes in one canonical domain, integer ledger amounts and a 32-byte
// CSPRNG salt. A hash binds data and grants no authority; hooks verify against approved private data.
import { getAddress, keccak256, toUtf8Bytes, TypedDataEncoder } from 'ethers';

/**
 * `verifyingContract` is fixed per commitment kind, never the contract that stores the commitment. The chain id is the
 * configured `CHAIN_ID`, checked against the Organization's own Besu node at start; nothing else in the domain differs
 * between Organizations, and it never changes for a commitment already made.
 */
const domain = (chainId: number, kind: string) => ({
  name: 'RD-v2',
  version: '1',
  chainId,
  verifyingContract: getAddress(`0x${keccak256(toUtf8Bytes(`RD-v2.${kind}`)).slice(-40)}`),
});

const conversionReferenceTypes = {
  ConversionReference: [
    { name: 'schemaVersion', type: 'uint16' },
    { name: 'reference', type: 'string' },
    { name: 'conversionType', type: 'uint8' },
    { name: 'wallet', type: 'string' },
    { name: 'amount', type: 'uint256' },
    { name: 'salt', type: 'bytes32' },
  ],
};

/** The issuance enum value of the RD core hook's `ConversionType`. */
export const conversionTypes = { ISSUANCE: 0 } as const;

export interface ConversionReferencePreimage {
  reference: string;
  conversionType: keyof typeof conversionTypes;
  wallet: string;
  /** Raw ledger units. */
  amount: string;
  salt: string;
}

/** The `ConversionReference` commitment: the key the RD core hook registers and the only data a mint carries on the ledger. */
export function conversionReferenceCommitment(chainId: number, p: ConversionReferencePreimage): string {
  return TypedDataEncoder.hash(domain(chainId, 'ConversionReference'), conversionReferenceTypes, {
    schemaVersion: 1,
    reference: p.reference,
    conversionType: conversionTypes[p.conversionType],
    wallet: p.wallet,
    amount: p.amount,
    salt: p.salt,
  });
}
