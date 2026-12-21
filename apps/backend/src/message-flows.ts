// What each flow takes from other Organizations: its Business Message handlers and its routes on the mTLS listener. Only
// this module and the wiring (`server.ts`) know both messaging and the flows; `messaging.ts` never imports a flow.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { receiveAuctionAnnouncement, receiveAuctionBid, receiveBidResult } from './auctions.ts';
import type { Envelope } from './business-message.ts';
import { calendarPeerRoutes, receiveCalendarAcknowledgement, receiveCalendarVersion } from './calendar.ts';
import { biOrganizationId } from './config.ts';
import { receiveConversionRequest, receiveConversionResult, receiveConversionStatus } from './conversions.ts';
import { receiveEntitlementNotification } from './coupon-events.ts';
import { receiveEntitlementPayment } from './coupon-payments.ts';
import { receiveInstanceCleared, receiveInstanceCompromised } from './integrity.ts';
import { receiveRedemptionNotification, receiveRedemptionPaid } from './maturity-redemptions.ts';
import { enqueueMessage, type MessageHandlers, type Messaging } from './messaging.ts';
import { receiveAwardAtom, receiveAwardNotification, receiveAwardPrepared, receiveAwardRefused } from './primary-awards.ts';
import { receiveAcceptanceWithdrawn, receiveDebitCancelled, receiveDebitReordered, receiveDebitSubmitted } from './rd-debits.ts';
import { receiveModuleAnnounced, receiveModuleCancelled } from './rd-modules.ts';
import { receiveConversionCancel, receiveConversionLock, receiveRedemptionResult, receiveRedemptionStatus } from './redemptions.ts';
import { receiveTradeAcceptance, receiveTradeAtom, receiveTradeCancellation, receiveTradePrepared, receiveTradeProposal, receiveTradeRejection, receiveTradeTransfer } from './secondary-trades.ts';
import { receiveDebitStatus } from './transfers.ts';

/** Only BI keeps the payment queue: a bank that gets another bank's entry records nothing of it. */
const atBi =
  (receive: (db: pg.PoolClient, e: Envelope) => Promise<void>): MessageHandlers[string] =>
  async (db, e, m) => {
    if (m.organizationId === biOrganizationId) return receive(db, e);
    console.error(JSON.stringify({ alert: 'message-for-bi', messageType: e.messageType, senderOrganizationId: e.senderOrganizationId }));
  };

export const messageHandlers: MessageHandlers = {
  'test.ping': async (db, e) => {
    if (e.payload.replyTo) return;
    // The result travels back as a separate Business Message (spec §7.8).
    await enqueueMessage(db, {
      messageType: 'test.ping',
      recipientOrganizationId: e.senderOrganizationId,
      correlationId: e.correlationId,
      schemaVersion: 1,
      payload: { note: 'answer', replyTo: e.messageId },
    });
  },
  'calendar.version': receiveCalendarVersion,
  'calendar.acknowledgement': receiveCalendarAcknowledgement,
  'conversion.request': receiveConversionRequest,
  'conversion.result': (db, e) => (e.payload.conversionType === 'REDEMPTION' ? receiveRedemptionResult(db, e) : receiveConversionResult(db, e)),
  'conversion.status': (db, e) => (e.payload.conversionType === 'REDEMPTION' ? receiveRedemptionStatus(db, e) : receiveConversionStatus(db, e)),
  'conversion.lock': receiveConversionLock,
  'conversion.cancel': receiveConversionCancel,
  'instance.compromised': receiveInstanceCompromised,
  'instance.cleared': receiveInstanceCleared,
  'rd.module.announced': receiveModuleAnnounced,
  'rd.module.cancelled': receiveModuleCancelled,
  'rd.debit.submitted': atBi(receiveDebitSubmitted),
  'rd.debit.reordered': atBi(receiveDebitReordered),
  'rd.debit.cancelled': atBi(receiveDebitCancelled),
  'rd.acceptance.withdrawn': atBi(receiveAcceptanceWithdrawn),
  'rd.debit.status': receiveDebitStatus,
  'auction.announcement': receiveAuctionAnnouncement,
  'auction.bid': receiveAuctionBid,
  'auction.bid.result': receiveBidResult,
  'award.notification': receiveAwardNotification,
  'award.prepared': receiveAwardPrepared,
  'award.atom': receiveAwardAtom,
  'award.refused': receiveAwardRefused,
  'trade.proposal': receiveTradeProposal,
  'trade.acceptance': receiveTradeAcceptance,
  'trade.rejection': receiveTradeRejection,
  'trade.transfer': receiveTradeTransfer,
  'trade.prepared': receiveTradePrepared,
  'trade.atom': receiveTradeAtom,
  'trade.cancellation': receiveTradeCancellation,
  'entitlement.notification': receiveEntitlementNotification,
  'entitlement.payment': receiveEntitlementPayment,
  'redemption.notification': receiveRedemptionNotification,
  'redemption.paid': receiveRedemptionPaid,
};

export async function peerRoutes(app: FastifyInstance, { pool, organizationId }: Messaging) {
  // BI serves Business Calendar versions to the banks, which fetch one they do not hold (spec §7.9).
  if (organizationId === biOrganizationId) await app.register(calendarPeerRoutes, { pool });
}
