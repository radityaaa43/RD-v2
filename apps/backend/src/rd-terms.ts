// What a bank signs with its RD Settlement Wallet for BI's obligation module (RdObligation.sol), as EIP-712 digests bound to
// the chain and to RD's Noto: a replaced module needs no new signature.
import { AbiCoder, encodeBytes32String, getBytes, hexlify, Signature, toUtf8Bytes, TypedDataEncoder } from 'ethers';

/** A debit a bank allows BI to make: one entry of the payment queue. Its digest is the entry's id. */
export interface DebitTerms {
  kind: string;
  urgent: boolean;
  priority: number;
  payer: string;
  payee: string;
  amount: string;
  /** Besu time, seconds. */
  notBefore: number;
  expiry: number;
  /** `bytes4`. */
  purposeCode: string;
  contractRef: string;
  nonce: string;
}

/** RD a payee agrees to have on its way to it, locked by `payer`, until `deadline` (seconds, Besu time). */
export interface AcceptanceTerms {
  payer: string;
  payee: string;
  amount: string;
  deadline: number;
  nonce: string;
}

export const transferKind = encodeBytes32String('TRANSFER');
/** Four letters or digits as `bytes4`. */
export const purposeBytes = (code: string) => hexlify(toUtf8Bytes(code));

const digest = (name: string, fields: string, rdNoto: string, chainId: number, value: object) =>
  TypedDataEncoder.hash(
    { name: 'RD-v2', version: '1', chainId, verifyingContract: rdNoto },
    { [name]: fields.split(',').map((f) => ({ type: f.split(' ')[0]!, name: f.split(' ')[1]! })) },
    value,
  );

/** Each digest a bank's RD Settlement Wallet signs, for one RD on one chain. */
export const rdDigests = (rdNoto: string, chainId: number) => ({
  debit: (t: DebitTerms) =>
    digest(
      'RdDebit',
      'bytes32 kind,bool urgent,uint8 priority,address payer,address payee,uint256 amount,uint64 notBefore,uint64 expiry,bytes4 purposeCode,bytes32 contractRef,bytes32 nonce',
      rdNoto,
      chainId,
      t,
    ),
  cancellation: (id: string) => digest('RdDebitCancellation', 'bytes32 id', rdNoto, chainId, { id }),
  /** `number`: the entry's changes of order so far, and this one. */
  order: (id: string, urgent: boolean, priority: number, number: number) =>
    digest('RdDebitOrder', 'bytes32 id,bool urgent,uint8 priority,uint256 number', rdNoto, chainId, { id, urgent, priority, number }),
  acceptance: (a: AcceptanceTerms) => digest('RdAcceptance', 'address payer,address payee,uint256 amount,uint64 deadline,bytes32 nonce', rdNoto, chainId, a),
  withdrawal: (acceptance: string) => digest('RdAcceptanceWithdrawal', 'bytes32 acceptance', rdNoto, chainId, { acceptance }),
});

/** An entry's place: the lower goes first. The contract's own rule: every urgent one, then by priority. */
export const debitRank = (urgent: boolean, priority: number) => (urgent ? priority : 256 + priority);

/** The `data` of a transfer a bank makes by itself: its commitment, and the place it claims before what the bank has waiting. */
export const directTransferData = (commitment: string, urgent: boolean, priority: number) =>
  AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [commitment, debitRank(urgent, priority)]);

/** The `data` of an RD lock for a DvP: the payee's acceptance. */
export function acceptanceData(deadline: number, nonce: string, signature: string) {
  const { r, s, v } = Signature.from(hexlify(getBytes(signature)));
  return AbiCoder.defaultAbiCoder().encode(['uint64', 'bytes32', 'bytes32', 'bytes32', 'uint8'], [deadline, nonce, r, s, v]);
}

/** Today's end of the RD service hours (WIB, HH:MM; midnight when not set), or tomorrow's once it has passed. */
export function serviceEnd(now: Date, closes = '24:00') {
  const [h, m] = closes.split(':').map(Number) as [number, number];
  const wib = 7 * 3_600_000;
  const day = 24 * 3_600_000;
  const end = Math.floor((now.getTime() + wib) / day) * day - wib + (h * 60 + m) * 60_000;
  return new Date(end > now.getTime() ? end : end + day);
}
