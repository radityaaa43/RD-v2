// Commitments (spec §2.8, ADR-0018): unsigned EIP-712 hashes in one canonical domain, integer ledger amounts and a 32-byte
// CSPRNG salt. A hash binds data and grants no authority; hooks verify against approved private data.
import { getAddress, keccak256, toUtf8Bytes, TypedDataEncoder } from 'ethers';

/** The sandbox ledger (infra/devnet: Besu QBFT chain id 1337). */
const chainId = 1337;

/** `verifyingContract` is fixed per commitment kind, never the contract that stores the commitment. */
const domain = (kind: string) => ({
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
export function conversionReferenceCommitment(p: ConversionReferencePreimage): string {
  return TypedDataEncoder.hash(domain('ConversionReference'), conversionReferenceTypes, {
    schemaVersion: 1,
    reference: p.reference,
    conversionType: conversionTypes[p.conversionType],
    wallet: p.wallet,
    amount: p.amount,
    salt: p.salt,
  });
}
