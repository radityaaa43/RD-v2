import { describe, expect, it } from 'vitest';
import { parseOrganizationConfig } from '../src/config.ts';

const bri = {
  id: 'bri',
  name: 'Bank BRI',
  role: 'bank',
  wallets: [
    { id: 'bri.rd.settlement', function: 'rd.settlement', signingIdentity: 'bri.rd.settlement' },
    { id: 'bri.dfabi.holding', function: 'dfabi.holding', signingIdentity: 'bri.dfabi.holding' },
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
    const extra = { id: 'bri.rd.liquidity', function: 'rd.liquidity', signingIdentity: 'bri.rd.liquidity' };

    const config = parseOrganizationConfig({ ...bri, wallets: [...bri.wallets, extra] });

    expect(config.wallets.map((w) => w.id)).toEqual(['bri.rd.settlement', 'bri.dfabi.holding', 'bri.rd.liquidity']);
  });

  it('accepts BI with its Treasury and Custodian Wallets', () => {
    expect(parseOrganizationConfig(bi).role).toBe('bi');
  });

  it('refuses a bank without a DFABI Holding Wallet', () => {
    expect(() => parseOrganizationConfig({ ...bri, wallets: [bri.wallets[0]] })).toThrow(
      'bri needs exactly one dfabi.holding Wallet',
    );
  });

  it('refuses a bank with two RD Settlement Wallets', () => {
    const second = { id: 'bri.rd.settlement-2', function: 'rd.settlement', signingIdentity: 'bri.rd.settlement-2' };

    expect(() => parseOrganizationConfig({ ...bri, wallets: [...bri.wallets, second] })).toThrow(
      'bri needs exactly one rd.settlement Wallet',
    );
  });

  it('refuses BI without a Custodian Wallet', () => {
    expect(() => parseOrganizationConfig({ ...bi, wallets: [bi.wallets[0]] })).toThrow('bi needs exactly one custodian Wallet');
  });

  it('refuses two Wallets with the same id', () => {
    expect(() => parseOrganizationConfig({ ...bri, wallets: [...bri.wallets, bri.wallets[1]] })).toThrow(
      'duplicate Wallet id bri.dfabi.holding',
    );
  });

  it('refuses a Wallet without a Signing Identity', () => {
    const wallets = [bri.wallets[0], { id: 'bri.dfabi.holding', function: 'dfabi.holding' }];

    expect(() => parseOrganizationConfig({ ...bri, wallets })).toThrow('Wallet bri.dfabi.holding needs a signingIdentity');
  });
});
