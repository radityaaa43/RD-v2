import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  awardsFrom,
  bidWindow,
  canDeploySeries,
  cancelsAward,
  canProposeInventoryBurn,
  canProposeMint,
  canProposeTranche,
  canSetAwards,
  canRequestCouponOverride,
  decidesAwards,
  decidesInstruction,
  decidesInventoryBurn,
  decidesMint,
  decidesSweep,
  canProposeSweep,
  decidesTranche,
  redeems,
  redemptionEventActions,
  requestsRetirement,
  retirementActions,
  seriesActions,
  tradeActions,
} from './dfabi-actions.ts';

const operator = { id: 'operator', roles: ['bi.operator'] };
const otherOperator = { id: 'operator-2', roles: ['bi.operator'] };
const approver = { id: 'approver', roles: ['bi.approver'] };
const issuerRep = { id: 'issuer-rep', roles: ['bi.issuer-rep'] };
const supervisor = { id: 'supervisor', roles: ['bi.supervisor'] };
const version = (status: string, checkerId: string | null = null) => ({ status, makerId: operator.id, checkerId });

test('only its maker submits a draft terms version', () => {
  assert.deepEqual(seriesActions(version('DRAFT'), operator), ['submit']);
  assert.deepEqual(seriesActions(version('DRAFT'), otherOperator), []);
  assert.deepEqual(seriesActions(version('DRAFT'), approver), []);
});

test('a BI Approver approves or rejects a submitted version, never its maker', () => {
  assert.deepEqual(seriesActions(version('PENDING_APPROVAL'), approver), ['approve', 'reject']);
  assert.deepEqual(seriesActions(version('PENDING_APPROVAL'), { id: operator.id, roles: ['bi.approver'] }), []);
  assert.deepEqual(seriesActions(version('PENDING_APPROVAL'), issuerRep), []);
});

test("the Issuer Representative gives or refuses the Issuer's approval, never as maker or checker", () => {
  assert.deepEqual(seriesActions(version('PENDING_ISSUER_APPROVAL', approver.id), issuerRep), ['issuer-approve', 'reject']);
  assert.deepEqual(seriesActions(version('PENDING_ISSUER_APPROVAL', issuerRep.id), issuerRep), []);
  assert.deepEqual(seriesActions(version('PENDING_ISSUER_APPROVAL', approver.id), approver), []);
});

test('a BI Operator prepares a change of terms once no version is open; readers do nothing', () => {
  assert.deepEqual(seriesActions(version('APPROVED', approver.id), otherOperator), ['change-terms']);
  assert.deepEqual(seriesActions(version('REJECTED', approver.id), operator), ['change-terms']);
  for (const status of ['DRAFT', 'PENDING_APPROVAL', 'PENDING_ISSUER_APPROVAL', 'APPROVED']) assert.deepEqual(seriesActions(version(status), supervisor), []);
});

test('a BI Operator creates the Asset Instance of an approved Series that has no live one', () => {
  const approved = { inForce: { termsVersion: 1 } };
  assert.equal(canDeploySeries(approved, [], operator), true);
  assert.equal(canDeploySeries(approved, [{ status: 'ABANDONED' }], operator), true);
  assert.equal(canDeploySeries(approved, [{ status: 'ABANDONED' }, { status: 'DRAFT' }], operator), false);
  assert.equal(canDeploySeries({ inForce: null }, [], operator), false);
  assert.equal(canDeploySeries(approved, [], approver), false);
});

test('a BI Operator proposes the Tranche of an active Series once, again only after a rejection', () => {
  assert.equal(canProposeTranche('ACTIVE', [], operator), true);
  assert.equal(canProposeTranche('ACTIVE', [{ status: 'REJECTED' }], operator), true);
  assert.equal(canProposeTranche('ACTIVE', [{ status: 'PENDING_APPROVAL' }], operator), false);
  assert.equal(canProposeTranche('DEPLOYED', [], operator), false);
  assert.equal(canProposeTranche('ACTIVE', [], approver), false);
});

test('a BI Approver decides a pending Tranche or proposed Awards, never their maker', () => {
  assert.equal(decidesTranche({ status: 'PENDING_APPROVAL', makerId: operator.id }, approver), true);
  assert.equal(decidesTranche({ status: 'PENDING_APPROVAL', makerId: approver.id }, approver), false);
  assert.equal(decidesTranche({ status: 'APPROVED', makerId: operator.id }, approver), false);
  assert.equal(decidesTranche({ status: 'PENDING_APPROVAL', makerId: operator.id }, otherOperator), false);
  assert.equal(decidesAwards({ status: 'PROPOSED', makerId: operator.id }, approver), true);
  assert.equal(decidesAwards({ status: 'PROPOSED', makerId: approver.id }, approver), false);
  assert.equal(decidesAwards({ status: 'APPROVED', makerId: operator.id }, approver), false);
  assert.equal(decidesAwards({ status: null, makerId: null }, approver), false);
});

test('a BI Operator sets Awards once the bid window has ended, until they are approved', () => {
  assert.equal(canSetAwards('CLOSED', operator), true);
  assert.equal(canSetAwards('AWARDS_PROPOSED', operator), true);
  for (const status of ['SCHEDULED', 'OPEN', 'AWARDED']) assert.equal(canSetAwards(status, operator), false);
  assert.equal(canSetAwards('CLOSED', approver), false);
});

test("a BI Operator proposes a Tranche's mint authorization once all its Auctions are awarded and none is open", () => {
  assert.equal(canProposeMint(['AWARDED', 'AWARDED'], [], operator), true);
  assert.equal(canProposeMint(['AWARDED'], [{ status: 'REJECTED' }], operator), true);
  assert.equal(canProposeMint(['AWARDED', 'AWARDS_PROPOSED'], [], operator), false);
  assert.equal(canProposeMint([], [], operator), false);
  assert.equal(canProposeMint(['AWARDED'], [{ status: 'REJECTED' }, { status: 'PENDING_APPROVAL' }], operator), false);
  assert.equal(canProposeMint(['AWARDED'], [{ status: 'APPROVED' }], operator), false);
  assert.equal(canProposeMint(['AWARDED'], [], approver), false);
});

test('a BI Approver decides a pending mint authorization, never its maker', () => {
  assert.equal(decidesMint({ status: 'PENDING_APPROVAL', makerId: operator.id }, approver), true);
  assert.equal(decidesMint({ status: 'PENDING_APPROVAL', makerId: approver.id }, approver), false);
  assert.equal(decidesMint({ status: 'APPROVED', makerId: operator.id }, approver), false);
  assert.equal(decidesMint({ status: 'PENDING_APPROVAL', makerId: otherOperator.id }, operator), false);
  assert.equal(decidesMint({ status: 'PENDING_APPROVAL', makerId: operator.id }, supervisor), false);
});

test('the bid window: scheduled before it opens, open until it ends, then closed', () => {
  const auction = { windowStart: '2026-12-18T02:00:00Z', windowEnd: '2026-12-18T04:00:00Z' };
  assert.equal(bidWindow(auction, new Date('2026-12-18T01:59:59Z')), 'SCHEDULED');
  assert.equal(bidWindow(auction, new Date('2026-12-18T02:00:00Z')), 'OPEN');
  assert.equal(bidWindow(auction, new Date('2026-12-18T03:59:59Z')), 'OPEN');
  assert.equal(bidWindow(auction, new Date('2026-12-18T04:00:00Z')), 'CLOSED');
});

test('a checker of the operation decides a pending Instruction, never its maker', () => {
  const bid = { operation: 'auction.bid', status: 'pending', makerId: 'bank-operator' };
  const bankApprover = { id: 'bank-approver', roles: ['bank.approver'] };
  assert.equal(decidesInstruction(bid, bankApprover), true);
  assert.equal(decidesInstruction({ ...bid, status: 'approved' }, bankApprover), false);
  assert.equal(decidesInstruction({ ...bid, makerId: bankApprover.id }, bankApprover), false);
  assert.equal(decidesInstruction(bid, approver), false);
  assert.equal(decidesInstruction({ operation: 'rd.issuance.void', status: 'pending', makerId: operator.id }, approver), true);
  assert.equal(decidesInstruction({ operation: 'unknown', status: 'pending', makerId: operator.id }, approver), false);
});

test('Awards go to the top N ranked bids, in full but for an optional partial fill on the last', () => {
  const bids = [
    { id: 'b1', nominal: '1000000000', price: null, yield: '6.1' },
    { id: 'b2', nominal: '3000000000', price: null, yield: '6.2' },
    { id: 'b3', nominal: '2000000000', price: null, yield: '6.3' },
  ];
  const prices = { b1: '98.5', b2: '98.4', b3: '98.3' };
  assert.deepEqual(awardsFrom(bids, { count: 2, lastNominal: '1.000.000.000', prices }, 'YIELD'), {
    awards: [
      { bidId: 'b1', nominal: '1000000000', price: '98.5', yield: '6.1' },
      { bidId: 'b2', nominal: '1000000000', price: '98.4', yield: '6.2' },
    ],
  });
  const priced = [{ id: 'p1', nominal: '5000000', price: '99.1', yield: null }];
  assert.deepEqual(awardsFrom(priced, { count: 1, lastNominal: '', prices: {} }, 'PRICE'), { awards: [{ bidId: 'p1', nominal: '5000000', price: '99.1' }] });
  assert.deepEqual(awardsFrom(bids, { count: 0, lastNominal: '', prices }, 'YIELD'), { problem: 'Award between 1 and 3 of the ranked bids' });
  assert.deepEqual(awardsFrom(bids, { count: 4, lastNominal: '', prices }, 'YIELD'), { problem: 'Award between 1 and 3 of the ranked bids' });
  assert.deepEqual(awardsFrom(bids, { count: 1, lastNominal: '1.000,50', prices }, 'YIELD'), { problem: "Enter the last bid's Award Nominal in whole rupiah" });
  assert.deepEqual(awardsFrom(bids, { count: 1, lastNominal: '2.000.000.000', prices }, 'YIELD'), { problem: "A partial fill stays below the last bid's Nominal" });
});

test("the buyer's Bank Operator accepts or rejects a proposal's current version before its deadline; the seller's proposes a new version until the transfer exists", () => {
  const bankOperator = { id: 'bank-operator', roles: ['bank.operator'] };
  const bankApprover = { id: 'bank-approver', roles: ['bank.approver'] };
  const now = new Date('2027-01-08T03:00:00Z');
  const trade = (side: 'SELL' | 'BUY', status: string, deadline = '2027-01-08T04:00:00Z') => ({ side, status, deadline });
  assert.deepEqual(tradeActions(trade('BUY', 'PROPOSED'), bankOperator, now), ['accept', 'reject']);
  assert.deepEqual(tradeActions(trade('BUY', 'PROPOSED', '2027-01-08T03:00:00Z'), bankOperator, now), []);
  assert.deepEqual(tradeActions(trade('BUY', 'PROPOSED'), bankApprover, now), []);
  assert.deepEqual(tradeActions(trade('BUY', 'ACCEPTED'), bankOperator, now), []);
  for (const status of ['PROPOSED', 'ACCEPTED', 'REJECTED']) assert.deepEqual(tradeActions(trade('SELL', status), bankOperator, now), ['revise']);
  for (const status of ['TRANSFER_PENDING', 'LEDGER_SETTLED', 'SETTLED', 'EXPIRED', 'FAILED']) assert.deepEqual(tradeActions(trade('SELL', status), bankOperator, now), []);
});

test('either bank cancels a DvP until it settles; a FoP trade has nothing to cancel', () => {
  const bankOperator = { id: 'bank-operator', roles: ['bank.operator'] };
  const now = new Date('2027-01-08T03:00:00Z');
  const dvp = (side: 'SELL' | 'BUY', status: string) => ({ side, status, deadline: '2027-01-08T04:00:00Z', settlementMode: 'DVP' });
  assert.deepEqual(tradeActions(dvp('SELL', 'ACCEPTED'), bankOperator, now), ['revise', 'cancel']);
  for (const status of ['PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'EXECUTING', 'RECOVERY_PENDING']) {
    assert.deepEqual(tradeActions(dvp('SELL', status), bankOperator, now), ['cancel']);
    assert.deepEqual(tradeActions(dvp('BUY', status), bankOperator, now), ['cancel']);
  }
  for (const status of ['CANCELLING', 'LEDGER_SETTLED', 'SETTLED', 'CANCELLED', 'EXPIRED', 'FAILED']) assert.deepEqual(tradeActions(dvp('BUY', status), bankOperator, now), []);
  assert.deepEqual(tradeActions({ side: 'BUY', status: 'ACCEPTED', deadline: '2027-01-08T04:00:00Z', settlementMode: 'FOP' }, bankOperator, now), []);
  assert.deepEqual(tradeActions(dvp('BUY', 'PREPARED'), { id: 'viewer', roles: ['bank.viewer'] }, now), []);
});

test('a BI Approver decides DFABI market status and eligibility changes, never its own', () => {
  const biApprover = { id: 'bi-approver', roles: ['bi.approver'] };
  for (const operation of ['dfabi.market-status', 'dfabi.eligibility']) {
    assert.equal(decidesInstruction({ operation, status: 'pending', makerId: 'policy-admin' }, biApprover), true);
    assert.equal(decidesInstruction({ operation, status: 'pending', makerId: biApprover.id }, biApprover), false);
  }
});

test('a Bank Approver decides Trade Proposals, Acceptances and Rejections, never its own', () => {
  const bankApprover = { id: 'bank-approver', roles: ['bank.approver'] };
  for (const operation of ['trade.proposal', 'trade.acceptance', 'trade.rejection']) {
    assert.equal(decidesInstruction({ operation, status: 'pending', makerId: 'bank-operator' }, bankApprover), true);
    assert.equal(decidesInstruction({ operation, status: 'pending', makerId: bankApprover.id }, bankApprover), false);
  }
});

test('a BI Operator asks to release a held Coupon Event; nothing on the happy path, and a blocked beneficiary is not released', () => {
  const event = (statuses: string[], paymentStatus: string | null = 'PAYING', paymentFailure: string | null = null, status = 'REGISTERED') => ({
    status,
    paymentStatus,
    paymentFailure,
    entitlements: statuses.map((status) => ({ status })),
  });
  assert.equal(canRequestCouponOverride(event(['PAID', 'RETRY_PENDING']), operator), true);
  assert.equal(canRequestCouponOverride(event(['PAID', 'RETRY_PENDING']), approver), false);
  assert.equal(canRequestCouponOverride(event(['PAID', 'PAYMENT_BLOCKED']), operator), false);
  assert.equal(canRequestCouponOverride(event([], null, null, 'SNAPSHOT_FAILED'), operator), true);
  assert.equal(canRequestCouponOverride(event(['AUTHORIZED'], 'MINT_PENDING', 'the funding mint reverted: LeaseLapsed'), operator), true);
  assert.equal(canRequestCouponOverride(event(['APPROVED'], 'AUTHORIZATION_PENDING', 'the RD hook refused the Payment Authorizations: InvalidCommitment'), operator), true);
  assert.equal(canRequestCouponOverride(event(['APPROVED'], 'MINT_PENDING', 'the funding mint is not confirmed: submitted'), operator), false);
  assert.equal(canRequestCouponOverride(event(['APPROVED'], 'SCHEDULED'), operator), false);
});

test('a BI Operator proposes the inventory burn once the mint is final and every Award of the Tranche is terminal', () => {
  const minted = { status: 'APPROVED', minted: { transactionHash: '0x1', blockNumber: 1 } };
  assert.equal(canProposeInventoryBurn(minted, ['SETTLED', 'CANCELLED', 'FAILED'], [], operator), true);
  assert.equal(canProposeInventoryBurn(minted, ['SETTLED'], [{ status: 'REJECTED' }], operator), true);
  assert.equal(canProposeInventoryBurn(minted, ['SETTLED', 'CANCELLING'], [], operator), false);
  assert.equal(canProposeInventoryBurn(minted, [], [], operator), false);
  assert.equal(canProposeInventoryBurn({ status: 'APPROVED', minted: null }, ['CANCELLED'], [], operator), false);
  assert.equal(canProposeInventoryBurn(minted, ['CANCELLED'], [{ status: 'PENDING_APPROVAL' }], operator), false);
  assert.equal(canProposeInventoryBurn(minted, ['CANCELLED'], [{ status: 'APPROVED' }], operator), false);
  assert.equal(canProposeInventoryBurn(minted, ['CANCELLED'], [], approver), false);
});

test('a BI Approver decides a pending inventory burn, never its maker', () => {
  assert.equal(decidesInventoryBurn({ status: 'PENDING_APPROVAL', makerId: operator.id }, approver), true);
  assert.equal(decidesInventoryBurn({ status: 'PENDING_APPROVAL', makerId: approver.id }, approver), false);
  assert.equal(decidesInventoryBurn({ status: 'APPROVED', makerId: operator.id }, approver), false);
  assert.equal(decidesInventoryBurn({ status: 'PENDING_APPROVAL', makerId: 'x' }, operator), false);
});

test('a Bank Operator cancels a Primary Award only before its atom is final (T16-B)', () => {
  const bankOperator = { id: 'bank-operator', roles: ['bank.operator'] };
  for (const status of ['NOTIFIED', 'PREPARING', 'PREPARED', 'DELEGATING', 'DELEGATED', 'RECOVERY_PENDING']) assert.equal(cancelsAward({ status }, bankOperator), true, status);
  for (const status of ['LEDGER_SETTLED', 'SETTLED', 'CANCELLING', 'CANCELLED', 'FAILED']) assert.equal(cancelsAward({ status }, bankOperator), false, status);
  assert.equal(cancelsAward({ status: 'PREPARED' }, { id: 'viewer', roles: ['bank.viewer'] }), false);
});

test('a BI Approver, never the maker, then the Issuer Representative, neither maker nor checker, decide a Redemption Event', () => {
  const pending = { status: 'PENDING_APPROVAL', makerId: operator.id, checkerId: null };
  assert.deepEqual(redemptionEventActions(pending, approver), ['approve', 'reject']);
  assert.deepEqual(redemptionEventActions({ ...pending, makerId: approver.id }, approver), []);
  assert.deepEqual(redemptionEventActions(pending, issuerRep), []);
  const issuer = { status: 'PENDING_ISSUER_APPROVAL', makerId: operator.id, checkerId: approver.id };
  assert.deepEqual(redemptionEventActions(issuer, issuerRep), ['issuer-approve', 'reject']);
  assert.deepEqual(redemptionEventActions({ ...issuer, checkerId: issuerRep.id }, issuerRep), []);
  assert.deepEqual(redemptionEventActions(issuer, approver), []);
  assert.deepEqual(redemptionEventActions({ ...issuer, status: 'FUNDED' }, issuerRep), []);
});

test("only a Bank Operator redeems its bank's open Redemption", () => {
  const bankOperator = { id: 'bank-operator', roles: ['bank.operator'] };
  assert.equal(redeems({ status: 'OPEN' }, bankOperator), true);
  assert.equal(redeems({ status: 'DELEGATED' }, bankOperator), false);
  assert.equal(redeems({ status: 'OPEN' }, { id: 'viewer', roles: ['bank.viewer'] }), false);
});

test('a BI Operator proposes the proceeds sweep once every Award is terminal, an Award settled and the unsold inventory is burned', () => {
  const minted = { status: 'APPROVED', amount: '3000000000', minted: { transactionHash: '0x1', blockNumber: 1 } };
  const awards = [
    { status: 'SETTLED', nominal: '1000000000' },
    { status: 'CANCELLED', nominal: '2000000000' },
  ];
  const burned = [{ status: 'APPROVED', amount: '2000000000', burned: { transactionHash: '0x2', blockNumber: 2 } }];
  assert.equal(canProposeSweep(minted, awards, burned, [], operator), true);
  assert.equal(canProposeSweep(minted, awards, burned, [{ status: 'REJECTED' }], operator), true);
  assert.equal(canProposeSweep(minted, awards, burned, [{ status: 'PENDING_APPROVAL' }], operator), false);
  assert.equal(canProposeSweep(minted, awards, burned, [], approver), false);
  // Unsold inventory not burned yet, or its burn not final.
  assert.equal(canProposeSweep(minted, awards, [], [], operator), false);
  assert.equal(canProposeSweep(minted, awards, [{ status: 'APPROVED', amount: '2000000000', burned: null }], [], operator), false);
  // Everything sold: nothing to burn.
  assert.equal(canProposeSweep({ ...minted, amount: '1000000000' }, [awards[0]!], [], [], operator), true);
  // An Award not terminal, or no Award settled.
  assert.equal(canProposeSweep(minted, [awards[0]!, { status: 'CANCELLING', nominal: '2000000000' }], burned, [], operator), false);
  assert.equal(canProposeSweep({ ...minted, amount: '2000000000' }, [awards[1]!], burned, [], operator), false);
});

test('a BI Approver decides a pending proceeds sweep, never its maker', () => {
  assert.equal(decidesSweep({ status: 'PENDING_APPROVAL', makerId: operator.id }, approver), true);
  assert.equal(decidesSweep({ status: 'PENDING_APPROVAL', makerId: approver.id }, approver), false);
  assert.equal(decidesSweep({ status: 'APPROVED', makerId: operator.id }, approver), false);
  assert.equal(decidesSweep({ status: 'PENDING_APPROVAL', makerId: 'x' }, operator), false);
});

test('a BI Operator requests the Retirement of a MATURED or COMPROMISED Series only once every condition holds', () => {
  const met = [{ met: true }, { met: true }];
  assert.equal(requestsRetirement({ status: 'MATURED', conditions: met }, operator), true);
  assert.equal(requestsRetirement({ status: 'COMPROMISED', conditions: met }, operator), true);
  assert.equal(requestsRetirement({ status: 'MATURED', conditions: [{ met: true }, { met: false }] }, operator), false);
  for (const status of ['ACTIVE', 'TRADING_CLOSED', 'RETIRED']) assert.equal(requestsRetirement({ status, conditions: met }, operator), false, status);
  assert.equal(requestsRetirement({ status: 'MATURED', conditions: met }, approver), false);
});

test('a BI Approver, then for SBN the Issuer Representative, decide a Retirement; never its maker', () => {
  const pending = { status: 'PENDING_APPROVAL', makerId: operator.id, checkerId: null };
  assert.deepEqual(retirementActions(pending, approver), ['approve', 'reject']);
  assert.deepEqual(retirementActions({ ...pending, makerId: approver.id }, approver), []);
  assert.deepEqual(retirementActions({ status: 'PENDING_ISSUER_APPROVAL', makerId: operator.id, checkerId: approver.id }, issuerRep), ['issuer-approve', 'reject']);
  assert.deepEqual(retirementActions({ status: 'RETIRED', makerId: operator.id, checkerId: approver.id }, approver), []);
});
