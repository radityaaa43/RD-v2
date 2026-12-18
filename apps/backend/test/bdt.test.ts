// The BDT generator in isolation against the ICMA XSDs in bdt/ (spec §2.5, §11.1, AC-02.3).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bdtFor, validateBdt, type BdtTerms } from '../src/bdt.ts';

const srbi: BdtTerms = {
  seriesCode: 'SRBI-001',
  seriesName: 'SRBI 2027 Seri 1',
  seriesCodeSchema: 'BI SRBI series code',
  termsVersion: 1,
  documentDate: '2026-12-18',
  issuer: 'BI',
  interestType: 'ZERO_COUPON',
  denomination: '1000000000',
  issueDate: '2027-01-08',
  maturityDate: '2027-07-09',
  recordDateOffsetBusinessDays: 1,
  dltPlatformIdentifier: 'besu-qbft:1337',
};

const sbn: BdtTerms = {
  seriesCode: 'SBN-SIM-001',
  seriesName: 'SBN Simulasi FR-SIM 2029',
  seriesCodeSchema: 'SBN-SIM series code',
  termsVersion: 1,
  documentDate: '2026-12-18',
  issuer: 'GOVERNMENT',
  interestType: 'FIXED',
  denomination: '1000000',
  issueDate: '2027-01-15',
  maturityDate: '2029-03-15',
  coupon: { rate: '6.375', firstCouponDate: '2027-09-15' },
  recordDateOffsetBusinessDays: 2,
  dltPlatformIdentifier: 'besu-qbft:1337',
};

/** The text of every element `name` in a document, in order. */
const all = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((m) => m[1]);

describe('BDT generator', () => {
  it('writes an SRBI Series as a document that passes the three XSDs and business validation', async () => {
    const { document, problems } = await bdtFor(srbi);

    expect(problems).toEqual([]);
    expect(await validateBdt(document)).toEqual([]);
    expect(all(document, 'InterestType')).toEqual(['ZERO_COUPON']);
    expect(all(document, 'OtherIdentifierSchema')).toEqual(['BI SRBI series code']);
    expect(all(document, 'Identifier')).toEqual(['SRBI-001']);
    expect(all(document, 'SecurityShortName')).toEqual(['SRBI-001']);
    expect(all(document, 'MaturityDate')).toEqual(['2027-07-09']);
    expect(all(document, 'IssueDate')).toEqual(['2027-01-08']);
    expect(document).toContain('<SpecifiedDenomination><Value>1000000000</Value><AmountType>NOMINAL</AmountType><Currency>IDR</Currency></SpecifiedDenomination>');
    expect(all(document, 'PartyRoleType')).toEqual(['ISSUER', 'TOKENISATION_MANAGER', 'PLATFORM_OPERATOR', 'PLATFORM_OPERATOR']);
    expect(all(document, 'PartyType')).toEqual(['FINANCIAL_INSTITUTION']);
    expect(all(document, 'CityCalendar')).toEqual(['IDJA']);
    expect(all(document, 'RedemptionPaymentBasisType')).toEqual(['PAR']);
    expect(all(document, 'FinalRedemptionPercentage')).toEqual(['100']);
    expect(document).toContain(
      '<DLTPlatform><Type>Hyperledger Besu</Type><Accessibility>PERMISSIONED</Accessibility><Role>Registration, Clearing and Settlement</Role>',
    );
    expect(all(document, 'Custom')).toEqual(['besu-qbft:1337']);
  });

  it('writes an SBN Series with its semi-annual ACT/ACT ICMA coupons, long first coupon, Record Date and simulated sovereign Issuer', async () => {
    const { document, problems } = await bdtFor(sbn);

    expect(problems).toEqual([]);
    expect(await validateBdt(document)).toEqual([]);
    expect(all(document, 'InterestType')).toEqual(['FIXED']);
    expect(all(document, 'InterestRate')).toEqual(['6.375']);
    expect(all(document, 'InterestPaymentFrequency')).toEqual(['SEMIANNUALLY']);
    expect(all(document, 'DayCountFraction')).toEqual(['ICMA_ACT/ACT']);
    expect(all(document, 'BrokenDateType')).toEqual(['LONG']);
    expect(all(document, 'PaymentDate')).toEqual(['2027-09-15', '2027-09-15', '2028-03-15', '2028-09-15', '2029-03-15']);
    expect(all(document, 'InterestCommencementDate')).toEqual(['2027-01-15']);
    expect(document).toContain('<RecordDate><ReferenceDateDescription>business days before each coupon payment date</ReferenceDateDescription><NumberOfDays>2</NumberOfDays></RecordDate>');
    expect(all(document, 'PartyName')).toEqual(['Bank Indonesia', 'Republic of Indonesia (simulated issuance)', 'Bank Indonesia']);
    expect(all(document, 'PartyRoleType')).toEqual(['TOKENISATION_MANAGER', 'PLATFORM_OPERATOR', 'ISSUER', 'PLATFORM_OPERATOR']);
    expect(all(document, 'PartyType')).toEqual(['FINANCIAL_INSTITUTION', 'SOVEREIGN']);
    expect(all(document, 'OtherIdentifierSchema')).toEqual(['SBN-SIM series code']);
  });

  it('writes the BDT version of the XSDs it validates against', async () => {
    const { document } = await bdtFor(srbi);

    expect(all(document, 'BDTVersion')).toEqual(['2.1.0']);
  });

  it('holds approved terms only: no smart contract, contract address, mint time or ISIN', async () => {
    for (const terms of [srbi, sbn]) {
      const { document } = await bdtFor(terms);
      for (const forbidden of ['SmartContract', 'ExecutionTime', 'ISIN', 'BlockChainAddress', '0x']) expect(document).not.toContain(forbidden);
    }
  });

  it('writes the same bytes for the same terms, so a terms version has one CID', async () => {
    expect((await bdtFor(sbn)).document).toBe((await bdtFor({ ...sbn })).document);
  });

  it('refuses a document the XSDs do not accept, naming the element', async () => {
    const { document } = await bdtFor(srbi);

    const problems = await validateBdt(document.replace('<InterestType>ZERO_COUPON</InterestType>', '<InterestType>ZERO</InterestType>'));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/InterestType/);
  });

  it("accepts ICMA's own 2.1 DLT example against the XSDs, refusing only its ISIN", async () => {
    const example = readFileSync(new URL('../bdt/icma-bond-data-taxonomy-v2-dlt-example2.xml', import.meta.url), 'utf8');

    expect(await validateBdt(example)).toEqual(['ISIN is never part of a Series BDT document']);
  });

  it('refuses a document that is not XML', async () => {
    expect(await validateBdt('not xml')).not.toEqual([]);
  });

  it.each<[string, Partial<BdtTerms>, RegExp]>([
    ['a Maturity not after the Issue Date', { maturityDate: '2027-01-08' }, /Maturity/],
    ['a Denomination that is not a whole positive rupiah amount', { denomination: '0' }, /Denomination/],
    ['coupon terms on a discount Series', { coupon: { rate: '5', firstCouponDate: '2027-04-08' } }, /coupon/],
  ])('business validation refuses an SRBI Series with %s', async (_, change, problem) => {
    const { problems } = await bdtFor({ ...srbi, ...change });

    expect(problems).toEqual([expect.stringMatching(problem)]);
  });

  it.each<[string, Partial<BdtTerms>, RegExp]>([
    ['no coupon terms', { coupon: undefined }, /coupon/],
    ['a zero coupon rate', { coupon: { rate: '0', firstCouponDate: '2027-09-15' } }, /coupon rate/],
    ['a first coupon date before the Issue Date', { coupon: { rate: '6.375', firstCouponDate: '2027-01-01' } }, /first coupon/],
    ['a Maturity off the semi-annual schedule', { maturityDate: '2029-04-15' }, /schedule/],
  ])('business validation refuses an SBN Series with %s', async (_, change, problem) => {
    const { problems } = await bdtFor({ ...sbn, ...change });

    expect(problems).toEqual([expect.stringMatching(problem)]);
  });
});
