import { describe, expect, it } from 'vitest';
import { parseOrganizationConfig } from '../src/config.ts';

const bankA = {
  id: 'bank-a',
  name: 'Bank A',
  role: 'bank',
  wallets: [
    { id: 'bank-a.rd.settlement', function: 'rd.settlement', signingIdentity: 'bank-a.rd.settlement' },
    { id: 'bank-a.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'bank-a.dfabi.holding' },
  ],
};

const bi = {
  id: 'bi',
  name: 'Bank Indonesia',
  role: 'bi',
  wallets: [
    { id: 'bi.rd.treasury', function: 'rd.treasury', signingIdentity: 'bi.rd.treasury' },
    { id: 'bi.custodian', function: 'custodian', signingIdentity: 'bi.custodian' },
  ],
};

describe('Organization configuration', () => {
  it('accepts a bank with one RD Settlement Wallet, one DFABI Holding Wallet and further function Wallets', () => {
    const extra = { id: 'bank-a.rd.liquidity', function: 'rd.liquidity', signingIdentity: 'bank-a.rd.liquidity' };

    const config = parseOrganizationConfig({ ...bankA, wallets: [...bankA.wallets, extra] });

    expect(config.wallets.map((w) => w.id)).toEqual(['bank-a.rd.settlement', 'bank-a.dfabi.holding', 'bank-a.rd.liquidity']);
  });

  it('accepts BI with its Treasury and Custodian Wallets', () => {
    expect(parseOrganizationConfig(bi).role).toBe('bi');
  });

  it('refuses a bank without a DFABI Holding Wallet', () => {
    expect(() => parseOrganizationConfig({ ...bankA, wallets: [bankA.wallets[0]] })).toThrow(
      'bank-a needs exactly one dfabi.holding Wallet',
    );
  });

  it('refuses a bank with two RD Settlement Wallets', () => {
    const second = { id: 'bank-a.rd.settlement-2', function: 'rd.settlement', signingIdentity: 'bank-a.rd.settlement-2' };

    expect(() => parseOrganizationConfig({ ...bankA, wallets: [...bankA.wallets, second] })).toThrow(
      'bank-a needs exactly one rd.settlement Wallet',
    );
  });

  it('refuses BI without a Custodian Wallet', () => {
    expect(() => parseOrganizationConfig({ ...bi, wallets: [bi.wallets[0]] })).toThrow('bi needs exactly one custodian Wallet');
  });

  it('refuses two Wallets with the same id', () => {
    expect(() => parseOrganizationConfig({ ...bankA, wallets: [...bankA.wallets, bankA.wallets[1]] })).toThrow(
      'duplicate Wallet id bank-a.dfabi.holding',
    );
  });

  it('refuses a Wallet without a Signing Identity', () => {
    const wallets = [bankA.wallets[0], { id: 'bank-a.dfabi.holding', function: 'dfabi.holding' }];

    expect(() => parseOrganizationConfig({ ...bankA, wallets })).toThrow('Wallet bank-a.dfabi.holding needs a signingIdentity');
  });
});
