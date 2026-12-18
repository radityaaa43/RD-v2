import { AbiCoder, concat, keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import { checkChainId } from '../src/besu.ts';
import { conversionReferenceCommitment, couponPaymentKey, entitlementBatchCommitment, tradeCommitment } from '../src/commitments.ts';
import { scriptedBesu } from './scripted-besu.ts';
import { ScriptedLedger } from './scripted-paladin.ts';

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
    expect(conversionReferenceCommitment(1337, { ...preimage, conversionType: 'ISSUANCE' })).toBe(byHand({ ...preimage, amount: 1000000000n }));
  });

  it('a commitment stored earlier still verifies after a restart with the same CHAIN_ID; the domain names no Organization', () => {
    // Recorded once and kept: the hook holds it, so the same configuration must always yield it again.
    const stored = '0x3af13148b50e3856b0d4798f95be43155abe1655ef47297a4775c09c9fe60029';

    expect(conversionReferenceCommitment(1337, { ...preimage, conversionType: 'ISSUANCE' })).toBe(stored);
    expect(conversionReferenceCommitment(1338, { ...preimage, conversionType: 'ISSUANCE' })).not.toBe(stored);
  });

  it('changes with the Wallet, the amount or the salt', () => {
    const base = conversionReferenceCommitment(1337, { ...preimage, conversionType: 'ISSUANCE' });
    for (const change of [{ wallet: 'mandiri.rd.settlement' }, { amount: '1000000100' }, { salt: `0x${'cd'.repeat(32)}` }]) {
      expect(conversionReferenceCommitment(1337, { ...preimage, ...change, conversionType: 'ISSUANCE' })).not.toBe(base);
    }
  });
});

describe('CHAIN_ID against the Organization’s own Besu node (decisions of 2026-12-18)', () => {
  it('the backend starts only when CHAIN_ID is the chain id of its own Besu node', async () => {
    const besu = scriptedBesu(new ScriptedLedger(), { chainId: 1337 });

    await expect(checkChainId(besu, 1337)).resolves.toBeUndefined();
    await expect(checkChainId(besu, 1338)).rejects.toThrow("CHAIN_ID 1338 is not the chain id 1337 of this Organization's Besu node");
  });
});

describe('EntitlementBatch commitment (spec §2.8, §5.9 step 5)', () => {
  const eventId = k('SBN-SIM-001/C1');
  const salt = `0x${'5a'.repeat(32)}`;
  const bri = { entitlementId: k('SBN-SIM-001/C1/bri'), beneficiary: '0x00000000000000000000000000000000000000b1', amount: '3750000000' };
  const bca = { entitlementId: k('SBN-SIM-001/C1/bca'), beneficiary: '0x00000000000000000000000000000000000000b3', amount: '1250000000' };

  // Written out by hand from EIP-712: an array member is the keccak256 of its elements' concatenated struct hashes.
  function batchByHand(entitlements: (typeof bri)[]) {
    const domainSeparator = keccak256(
      abi.encode(
        ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
        [k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), k('RD-v2'), k('1'), 1337, `0x${k('RD-v2.EntitlementBatch').slice(-40)}`],
      ),
    );
    const entitlementType = 'Entitlement(bytes32 entitlementId,address beneficiary,uint256 amount)';
    const items = entitlements.map((e) =>
      keccak256(abi.encode(['bytes32', 'bytes32', 'address', 'uint256'], [k(entitlementType), e.entitlementId, e.beneficiary, BigInt(e.amount)])),
    );
    const structHash = keccak256(
      abi.encode(
        ['bytes32', 'uint16', 'bytes32', 'bytes32', 'bytes32'],
        [k(`EntitlementBatch(uint16 schemaVersion,bytes32 eventId,Entitlement[] entitlements,bytes32 salt)${entitlementType}`), 1, eventId, keccak256(concat(items)), salt],
      ),
    );
    return keccak256(concat(['0x1901', domainSeparator, structHash]));
  }

  it('is the EIP-712 hash of the Entitlement list sorted by Entitlement id, with the eventId', () => {
    const sorted = [bri, bca].sort((a, b) => (a.entitlementId < b.entitlementId ? -1 : 1));

    expect(entitlementBatchCommitment(1337, { eventId, entitlements: [bri, bca], salt })).toBe(batchByHand(sorted));
    expect(entitlementBatchCommitment(1337, { eventId, entitlements: [bca, bri], salt })).toBe(batchByHand(sorted));
  });

  it('changes with a beneficiary, an amount, the eventId or the salt', () => {
    const base = entitlementBatchCommitment(1337, { eventId, entitlements: [bri, bca], salt });
    for (const changed of [
      { eventId, entitlements: [{ ...bri, amount: '3750010000' }, bca], salt },
      { eventId, entitlements: [{ ...bri, beneficiary: bca.beneficiary }, bca], salt },
      { eventId: k('SBN-SIM-001/C2'), entitlements: [bri, bca], salt },
      { eventId, entitlements: [bri, bca], salt: `0x${'5b'.repeat(32)}` },
    ]) {
      expect(entitlementBatchCommitment(1337, changed)).not.toBe(base);
    }
  });
});

describe('Coupon Payment key (spec §5.9 step 9): the opaque data of a COUPON transfer', () => {
  it('is the value RdCoreHook.couponPaymentKey gives for the shared vector (RdCoreHookCoupon.t.sol)', () => {
    expect(couponPaymentKey(k('SBN-SIM-001/C1/bri'), `0x${'5a'.repeat(32)}`)).toBe('0xa399401f00437dc80f7799bed3e26042f7c42fd3d2fb6b2bbf47cbbdceca1d6a');
  });
});

describe('TradeProposal commitment (spec §5.8): what a Trade Acceptance binds', () => {
  const proposal = {
    tradeId: '6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b',
    version: 2,
    seller: 'bri',
    buyer: 'mandiri',
    seriesInstance: k('SRBI-001/1'),
    rdInstance: k('RD/1'),
    settlementMode: 'DVP',
    nominal: '20000000000000',
    cleanPrice: '985000',
    accruedInterest: '0',
    settlementAmount: '19700000000000',
    settlementDate: '2027-01-08',
    deadline: 1799999999,
    calendarVersion: 1,
    salt: `0x${'ab'.repeat(32)}`,
  };

  it('is the EIP-712 hash of the typed struct in the RD-v2 domain', () => {
    const domainSeparator = keccak256(
      abi.encode(
        ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
        [k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), k('RD-v2'), k('1'), 1337, `0x${k('RD-v2.TradeProposal').slice(-40)}`],
      ),
    );
    const structHash = keccak256(
      abi.encode(
        ['bytes32', 'uint16', 'bytes32', 'uint32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint64', 'uint32', 'bytes32'],
        [
          k(
            'TradeProposal(uint16 schemaVersion,string tradeId,uint32 version,string seller,string buyer,bytes32 seriesInstance,bytes32 rdInstance,string settlementMode,uint256 nominal,uint256 cleanPrice,uint256 accruedInterest,uint256 settlementAmount,string settlementDate,uint64 deadline,uint32 calendarVersion,bytes32 salt)',
          ),
          1,
          k(proposal.tradeId),
          2,
          k('bri'),
          k('mandiri'),
          proposal.seriesInstance,
          proposal.rdInstance,
          k('DVP'),
          20000000000000n,
          985000n,
          0n,
          19700000000000n,
          k('2027-01-08'),
          1799999999n,
          1,
          proposal.salt,
        ],
      ),
    );
    expect(tradeCommitment(1337, proposal)).toBe(keccak256(concat(['0x1901', domainSeparator, structHash])));
  });

  it('changes with the version, the Nominal, the price, the amounts, the deadline or the calendar version: a new version is never covered by an earlier acceptance', () => {
    const base = tradeCommitment(1337, proposal);
    for (const change of [
      { version: 3 },
      { nominal: '30000000000000' },
      { cleanPrice: '985001' },
      { accruedInterest: '100' },
      { settlementAmount: '19700000000100' },
      { rdInstance: k('RD/2') },
      { deadline: 1800000000 },
      { calendarVersion: 2 },
      { buyer: 'bca' },
    ]) {
      expect(tradeCommitment(1337, { ...proposal, ...change })).not.toBe(base);
    }
  });
});
