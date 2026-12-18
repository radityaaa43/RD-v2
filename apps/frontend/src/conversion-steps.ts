// What happens next with an RD Issuance, and who acts (spec §5.2, §9.8). BI owns compensation; a bank waits on BI's outcome.

export interface ConversionState {
  status: string;
  overdueAt: string | null;
  attempt: { status: string } | null;
  actions: string[];
  failure: string | null;
}

export function nextStep(c: ConversionState, role: 'bi' | 'bank'): string {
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
