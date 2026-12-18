// The BI Supervisor's notary view (GET /v1/supervision/ledger, #107, spec §8.4) and the bank positions it yields.

export interface Party {
  owner: string;
  organizationId: string | null;
  wallet: string | null;
}

export interface SupervisedInstance {
  instanceId: string;
  seriesCode: string;
  noto: string;
  status: string;
  total: string;
  holdings: (Party & { amount: string })[];
}

export interface Movement {
  seriesCode: string;
  transactionHash: string;
  blockNumber: number;
  kind: 'mint' | 'transfer' | 'burn';
  from: Party | null;
  to: Party | null;
  amount: string;
}

export interface SupervisedLedger {
  instances: SupervisedInstance[];
  movements: Movement[];
}

/** Each bank's RD balance and DFABI holdings over every Series, in raw ledger units, in the order of `banks`. */
export function bankPositions(ledger: SupervisedLedger, banks: string[]) {
  return banks.map((organizationId) => {
    const held = (rd: boolean) =>
      ledger.instances
        .filter((i) => (i.seriesCode === 'RD') === rd)
        .flatMap((i) => i.holdings)
        .filter((h) => h.organizationId === organizationId)
        .reduce((sum, h) => sum + BigInt(h.amount), 0n)
        .toString();
    return { organizationId, rd: held(true), dfabi: held(false) };
  });
}

/** Wallet functions as people name them (GLOSSARY.md). */
export const walletFunctions: Record<string, string> = {
  'rd.settlement': 'RD Settlement Wallet',
  'dfabi.holding': 'DFABI Holding Wallet',
  'rd.treasury': 'Treasury Wallet',
  custodian: 'Custodian Wallet',
};

/** A Wallet as people name it (GLOSSARY.md): `bri.rd.settlement` is Bank BRI's RD Settlement Wallet. */
export const walletName = (p: Party) => (p.wallet && walletFunctions[p.wallet.slice(`${p.organizationId}.`.length)]) || (p.wallet ? 'Unknown Wallet' : '');

const holdingOf = (p: Party | null) => !!p?.organizationId && p.wallet === `${p.organizationId}.dfabi.holding`;

/** Secondary Settlements as BI sees them on the ledger: DFABI moving from one bank's DFABI Holding Wallet to another's. */
export const secondarySettlements = (ledger: SupervisedLedger) =>
  ledger.movements.filter((m) => m.kind === 'transfer' && holdingOf(m.from) && holdingOf(m.to) && m.from!.organizationId !== m.to!.organizationId);
