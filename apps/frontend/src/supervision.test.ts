import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bankPositions, walletName, type SupervisedLedger } from './supervision.ts';

const holding = (organizationId: string | null, amount: string) => ({ owner: `0x${amount}`, organizationId, wallet: null, amount });

test("each bank's RD balance and DFABI holdings over every Series; BI's own Wallets and per-atom identities count for no bank", () => {
  const ledger: SupervisedLedger = {
    instances: [
      { instanceId: '0x01', seriesCode: 'RD', noto: '0xa', status: 'ACTIVE', total: '0', holdings: [holding('bri', '700'), holding('mandiri', '300'), holding(null, '1')] },
      { instanceId: '0x02', seriesCode: 'SRBI-2026-01', noto: '0xb', status: 'ACTIVE', total: '0', holdings: [holding('bi', '900'), holding('bri', '100')] },
      { instanceId: '0x03', seriesCode: 'FR0100', noto: '0xc', status: 'ACTIVE', total: '0', holdings: [holding('bri', '50')] },
    ],
    movements: [],
  };

  assert.deepEqual(bankPositions(ledger, ['bri', 'mandiri', 'bca']), [
    { organizationId: 'bri', rd: '700', dfabi: '150' },
    { organizationId: 'mandiri', rd: '300', dfabi: '0' },
    { organizationId: 'bca', rd: '0', dfabi: '0' },
  ]);
});

test('a Wallet is named by its function, as GLOSSARY.md names it', () => {
  assert.equal(walletName({ owner: '0x1', organizationId: 'bri', wallet: 'bri.rd.settlement' }), 'RD Settlement Wallet');
  assert.equal(walletName({ owner: '0x2', organizationId: 'bi', wallet: 'bi.custodian' }), 'Custodian Wallet');
});
