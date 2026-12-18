// What happens next with an RD conversion, and who acts (spec §5.2, §5.4, §9.8). BI owns compensation; a bank waits on BI's
// outcome, and may cancel its RD Redemption only while the burn-lock is with BI and not yet burned.

export interface ConversionState {
  conversionType?: 'ISSUANCE' | 'REDEMPTION';
  status: string;
  overdueAt: string | null;
  attempt: { status: string } | null;
  actions: string[];
  failure: string | null;
}

export function nextStep(c: ConversionState, role: 'bi' | 'bank'): string {
  if (c.conversionType === 'REDEMPTION') return redemptionStep(c, role);
  if (role === 'bank') {
    if (c.status === 'VOIDED') return 'BI voided it; the debit will be reversed';
    if (c.status === 'COMPENSATED') return 'Debit reversed; you may request RD issuance again';
    if (c.status === 'REJECTED') return 'Refused by BI; you may request RD issuance again';
    if (c.status === 'ISSUED') return '—';
    return c.overdueAt ? 'Overdue: BI is investigating; nothing to do' : 'Waiting for BI';
  }
  if (c.actions.includes('request-void')) {
    return c.overdueAt ? 'Overdue: a BI Operator may request a void' : 'The mint reverted: a BI Operator may request a void';
  }
  if (c.actions.includes('request-reversal')) return 'Void confirmed on the ledger: a BI Operator may request the reversal';
  switch (c.status) {
    case 'MINT_PENDING':
      return c.attempt?.status === 'UNKNOWN' ? 'Waiting for the ledger to show the mint' : 'Minting';
    case 'VOID_PENDING':
      return 'Voiding the Conversion Reference on the ledger';
    case 'REVERSAL_PENDING':
      return 'Reversing the debit in Mock RTGS';
    case 'COMPENSATED':
      return 'Debit reversed';
    case 'ISSUED':
    case 'REJECTED':
      return '—';
    default:
      return 'In progress';
  }
}

function redemptionStep(c: ConversionState, role: 'bi' | 'bank'): string {
  switch (c.status) {
    case 'REDEMPTION_REQUESTED':
      return role === 'bank' ? 'Waiting for BI to accept, then your Wallet burn-locks the RD' : 'Checking the request; then the bank burn-locks';
    case 'LOCKED':
      return role === 'bank' ? 'Burn-locked; delegating the lock to BI' : 'Checking the burn-lock on the ledger';
    case 'DELEGATED':
      if (role === 'bank') return c.actions.includes('cancel') ? 'With BI for the burn; you may still cancel' : 'Cancel requested; BI returns the RD unless the burn is final';
      return c.attempt?.status === 'UNKNOWN' ? 'Waiting for the ledger to show the burn' : 'Burning';
    case 'BURNED':
    case 'CREDIT_PENDING':
      return c.failure && role === 'bi' ? 'Burn final; the Giro credit is retried until it succeeds' : 'Burn final; crediting the Giro Account';
    case 'REJECTED':
      return role === 'bank' ? 'Refused before anything was locked; you may request RD redemption again' : '—';
    case 'CANCELLED':
      return role === 'bank' ? 'RD returned to your Wallet' : 'RD returned to the bank';
    default:
      return '—';
  }
}
