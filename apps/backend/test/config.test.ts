import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig, parseOrganizationConfig } from '../src/config.ts';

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

describe('Business Message configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-v2-config-'));
  afterAll(() => rmSync(dir, { recursive: true }));
  const file = (name: string, content: string) => {
    writeFileSync(join(dir, name), content);
    return join(dir, name);
  };
  const env = (overrides: Record<string, string> = {}) => ({
    ORGANIZATION_CONFIG: file('organization.json', JSON.stringify(bri)),
    DATABASE_URL: 'postgres://unused',
    PEER_PORT: '3443',
    PEERS_CONFIG: file('peers.json', '[]'),
    TLS_KEY_FILE: file('tls.key', 'key'),
    TLS_CERT_FILE: file('tls.crt', 'cert'),
    MESSAGE_SIGNING_KEY_FILE: file('signing.pem', generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()),
    MESSAGE_SIGNING_KEY_ID: 'bri.message.1',
    CHAIN_ID: '1337',
    ...overrides,
  });

  it('loads the peer listener, its TLS pair and the Business Message signing key', () => {
    const { messaging } = loadConfig(env());

    expect(messaging).toMatchObject({ port: 3443, signingKeyId: 'bri.message.1', tls: { key: 'key', cert: 'cert' } });
    expect(messaging?.signingKey.asymmetricKeyType).toBe('ed25519');
  });

  it('takes the EIP-712 chain id from CHAIN_ID, which it requires', () => {
    expect(loadConfig(env()).chainId).toBe(1337);
    expect(() => loadConfig(env({ CHAIN_ID: '' }))).toThrow('Missing required configuration CHAIN_ID');
    expect(() => loadConfig(env({ CHAIN_ID: '0x539' }))).toThrow('CHAIN_ID must be a positive integer');
  });

  it("refuses to start BI's backend with a Paladin node but no lease guard, unless the lease guard is configured off (§9.6)", () => {
    const biEnv = (overrides: Record<string, string>) => env({ ORGANIZATION_CONFIG: file('bi.json', JSON.stringify(bi)), PEER_PORT: '', ...overrides });
    expect(() => loadConfig(biEnv({ PALADIN_URL: 'http://paladin' }))).toThrow('LEASE_GUARD_ADDRESS');
    expect(loadConfig(biEnv({ PALADIN_URL: 'http://paladin', LEASE_GUARD_ADDRESS: '0x00000000000000000000000000000000000ea5e0' })).leaseGuardAddress).toBe('0x00000000000000000000000000000000000ea5e0');
    expect(loadConfig(biEnv({ PALADIN_URL: 'http://paladin', LEASE_GUARD: 'off' })).leaseGuardAddress).toBeUndefined();
    expect(loadConfig(env({ PALADIN_URL: 'http://paladin', PEER_PORT: '' })).leaseGuardAddress).toBeUndefined(); // a bank renews no lease
  });

  it('runs without a peer listener when PEER_PORT is unset', () => {
    expect(loadConfig({ ...env(), PEER_PORT: '' }).messaging).toBeUndefined();
  });

  it('refuses a Business Message signing key that is a ledger Signing Identity', () => {
    expect(() => loadConfig(env({ MESSAGE_SIGNING_KEY_ID: 'bri.rd.settlement' }))).toThrow(
      'The Business Message signing key must be separate from every Signing Identity',
    );
  });

  it('refuses a signing key that is not Ed25519', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    expect(() => loadConfig(env({ MESSAGE_SIGNING_KEY_FILE: file('ec.pem', ec) }))).toThrow('MESSAGE_SIGNING_KEY_FILE must hold an Ed25519 private key');
  });
});
