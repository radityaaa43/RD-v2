// Commitments (spec §2.8, ADR-0018): unsigned EIP-712 hashes in one canonical domain, integer ledger amounts and a 32-byte
// CSPRNG salt. A hash binds data and grants no authority; hooks verify against approved private data.
import { AbiCoder, getAddress, keccak256, toUtf8Bytes, TypedDataEncoder } from 'ethers';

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

/**
 * The commitment's conversion type: the RD core hook's `ConversionType` for an issuance, a redemption or a Coupon Event's
 * funding (`COUPON_FUNDING`, minted to the Treasury Wallet), 3 for a Primary Award proceeds sweep, whose commitment keys
 * its `ISSUANCE_PROCEEDS_SWEEP` Payment Authorization rather than a Conversion Reference, and 4 for a Redemption Event's
 * funding, which the hook registers through `registerRedemptionFundingReference` (its own `REDEMPTION_FUNDING`).
 */
export const conversionTypes = { ISSUANCE: 0, REDEMPTION: 1, COUPON_FUNDING: 2, ISSUANCE_PROCEEDS_SWEEP: 3, REDEMPTION_FUNDING: 4 } as const;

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

const notoDataTypes = {
  NotoData: [
    { name: 'schemaVersion', type: 'uint16' },
    { name: 'operationType', type: 'string' },
    { name: 'reference', type: 'string' },
    { name: 'wallet', type: 'string' },
    { name: 'amount', type: 'uint256' },
    { name: 'salt', type: 'bytes32' },
  ],
};

/**
 * The `NotoData` commitment (spec §2.8): the only `data` a Noto transfer carries on the ledger. It binds the operation type,
 * the business reference, the receiving Wallet and the amount (raw units) under a salt; none of them appears in plaintext.
 */
export function notoDataCommitment(chainId: number, p: { operationType: string; reference: string; wallet: string; amount: string; salt: string }): string {
  return TypedDataEncoder.hash(domain(chainId, 'NotoData'), notoDataTypes, { schemaVersion: 1, ...p });
}

const entitlementBatchTypes = {
  EntitlementBatch: [
    { name: 'schemaVersion', type: 'uint16' },
    { name: 'eventId', type: 'bytes32' },
    { name: 'entitlements', type: 'Entitlement[]' },
    { name: 'salt', type: 'bytes32' },
  ],
  Entitlement: [
    { name: 'entitlementId', type: 'bytes32' },
    { name: 'beneficiary', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
};

export interface Entitlement {
  entitlementId: string;
  /** The beneficiary's RD Settlement Wallet address. */
  beneficiary: string;
  /** Raw ledger units. */
  amount: string;
}

/**
 * The `EntitlementBatch` commitment of one Coupon Event (spec §5.9 step 5): the Entitlement list sorted by Entitlement id,
 * with the `eventId`. The Fixed Coupon Module recomputes it from the same list before it registers the batch.
 */
export function entitlementBatchCommitment(chainId: number, p: { eventId: string; entitlements: Entitlement[]; salt: string }): string {
  const entitlements = [...p.entitlements].sort((a, b) => (BigInt(a.entitlementId) < BigInt(b.entitlementId) ? -1 : 1));
  return TypedDataEncoder.hash(domain(chainId, 'EntitlementBatch'), entitlementBatchTypes, { schemaVersion: 1, eventId: p.eventId, entitlements, salt: p.salt });
}

const awardTypes = {
  Award: [
    { name: 'schemaVersion', type: 'uint16' },
    { name: 'awardReference', type: 'string' },
    { name: 'seriesInstance', type: 'bytes32' },
    { name: 'rdInstance', type: 'bytes32' },
    { name: 'bank', type: 'string' },
    { name: 'nominal', type: 'uint256' },
    { name: 'settlementAmount', type: 'uint256' },
    { name: 'settlementDate', type: 'string' },
    { name: 'salt', type: 'bytes32' },
  ],
};

export interface AwardPreimage {
  awardReference: string;
  /** Both Asset Instance ids, bytes32. */
  seriesInstance: string;
  rdInstance: string;
  /** The winning bank's Organization id. */
  bank: string;
  /** DFABI, raw ledger units. */
  nominal: string;
  /** RD, raw ledger units. */
  settlementAmount: string;
  settlementDate: string;
  salt: string;
}

/**
 * The `Award` commitment of a Primary Award (spec §5.6, ADR-0008): the trade commitment its atom binds to the operations,
 * so the winning bank can check, before it delegates, that the atom settles this Award between these instances and parties.
 */
export function awardCommitment(chainId: number, p: AwardPreimage): string {
  return TypedDataEncoder.hash(domain(chainId, 'Award'), awardTypes, { schemaVersion: 1, ...p });
}

const tradeProposalTypes = {
  TradeProposal: [
    { name: 'schemaVersion', type: 'uint16' },
    { name: 'tradeId', type: 'string' },
    { name: 'version', type: 'uint32' },
    { name: 'seller', type: 'string' },
    { name: 'buyer', type: 'string' },
    { name: 'seriesInstance', type: 'bytes32' },
    { name: 'rdInstance', type: 'bytes32' },
    { name: 'settlementMode', type: 'string' },
    { name: 'nominal', type: 'uint256' },
    { name: 'cleanPrice', type: 'uint256' },
    { name: 'accruedInterest', type: 'uint256' },
    { name: 'settlementAmount', type: 'uint256' },
    { name: 'settlementDate', type: 'string' },
    { name: 'deadline', type: 'uint64' },
    { name: 'calendarVersion', type: 'uint32' },
    { name: 'salt', type: 'bytes32' },
  ],
};

export interface TradeProposalPreimage {
  tradeId: string;
  version: number;
  /** Seller and buyer Organization ids. */
  seller: string;
  buyer: string;
  /** The Series' Asset Instance id, bytes32. */
  seriesInstance: string;
  /** The RD Asset Instance id the DvP RD leg pays in, bytes32; zero for FoP. */
  rdInstance: string;
  settlementMode: string;
  /** DFABI, raw ledger units. */
  nominal: string;
  /** Percent of face in hundred-thousandths (five decimals); 0 for FoP. */
  cleanPrice: string;
  /** RD, raw ledger units; 0 for FoP and SRBI. */
  accruedInterest: string;
  /** RD, raw ledger units: Nominal × clean price / 100 + accrued interest; 0 for FoP. */
  settlementAmount: string;
  settlementDate: string;
  /** Unix seconds. */
  deadline: number;
  calendarVersion: number;
  salt: string;
}

/**
 * The `TradeProposal` commitment of one Trade Proposal version (spec §5.8): what a Trade Acceptance binds. Both banks compute
 * it from the same terms; any change is a new version with a new commitment, so an earlier acceptance never covers it.
 */
export function tradeCommitment(chainId: number, p: TradeProposalPreimage): string {
  const { tradeId, version, seller, buyer, seriesInstance, rdInstance, settlementMode, nominal, cleanPrice, accruedInterest, settlementAmount, settlementDate, deadline, calendarVersion, salt } = p;
  return TypedDataEncoder.hash(domain(chainId, 'TradeProposal'), tradeProposalTypes, {
    schemaVersion: 1,
    ...{ tradeId, version, seller, buyer, seriesInstance, rdInstance, settlementMode, nominal, cleanPrice, accruedInterest, settlementAmount, settlementDate, deadline, calendarVersion, salt },
  });
}

/**
 * The opaque `data` of a Coupon Payment (RdCoreHook.couponPaymentKey): keccak256 of the `COUPON` payment type, the
 * Entitlement id and the EntitlementBatch salt, which stays with BI. Neither the Entitlement nor the type is on the ledger.
 */
export const couponPaymentKey = (entitlementId: string, salt: string) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(['uint8', 'bytes32', 'bytes32'], [0, entitlementId, salt]));
