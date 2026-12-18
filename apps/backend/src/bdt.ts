// The BDT generator (spec §2.5, ADR-0006): a Series' approved terms as an ICMA Bond Data Taxonomy XML document, checked
// against the three ICMA XSDs in bdt/ and the sandbox's business rules before it can be approved and pinned. The
// document holds approved terms only (no contract address, mint time or ISIN), and the same terms always yield the same
// bytes, so a terms version has exactly one CID.
import { readFileSync } from 'node:fs';
import { validateXML } from 'xmllint-wasm';

/** What the generator needs: one terms version of a Series, with its Product's configuration resolved. */
export interface BdtTerms {
  seriesCode: string;
  seriesName: string;
  seriesCodeSchema: 'BI SRBI series code' | 'SBN-SIM series code';
  termsVersion: number;
  /** The date the terms version was prepared (WIB); fixed per version so its document never changes. */
  documentDate: string;
  issuer: 'BI' | 'GOVERNMENT';
  interestType: 'ZERO_COUPON' | 'FIXED';
  /** Rupiah, a whole positive amount. */
  denomination: string;
  issueDate: string;
  maturityDate: string;
  /** Fixed coupon Series only: annual rate in percent, paid semi-annually, ACT/ACT ICMA. */
  coupon?: { rate: string; firstCouponDate: string };
  recordDateOffsetBusinessDays: number;
  /** The DLT platform identifier from network configuration, such as `besu-qbft:1337`. */
  dltPlatformIdentifier: string;
}

const xsdNames = ['icma-bond-data-taxonomy.xsd', 'icma-bond-data-taxonomy-enums.xsd', 'icma-bond-data-taxonomy-type-restrictions.xsd'];
const [mainXsd, ...includedXsds] = xsdNames.map((fileName) => ({
  fileName,
  contents: readFileSync(new URL(`../bdt/${fileName}`, import.meta.url), 'utf8'),
}));

/** The BDT version of the XSDs in bdt/, written into every document so it never claims a version it was not checked against. */
const bdtVersion = /<xs:schema[^>]*\sversion="([^"]+)"/.exec(mainXsd!.contents)![1]!;

/** BDT elements that would carry deployment data or a synthetic identifier: never in a Series document (spec §2.5). */
const forbiddenElements = ['SmartContract', 'ExecutionTime', 'ISIN', 'BlockChainAddress'];

/** Generates the document for a terms version; `problems` lists every business rule or XSD check it fails. */
export async function bdtFor(terms: BdtTerms): Promise<{ document: string; problems: string[] }> {
  const problems = businessProblems(terms);
  if (problems.length) return { document: '', problems };
  const document = generate(terms);
  return { document, problems: await validateBdt(document) };
}

/** Checks a document against the three XSDs and refuses the elements a Series document never holds. */
export async function validateBdt(document: string): Promise<string[]> {
  let result;
  try {
    result = await validateXML({ xml: [{ fileName: 'bdt.xml', contents: document }], schema: [mainXsd!], preload: includedXsds });
  } catch (err) {
    return [`not a BDT document: ${err instanceof Error ? err.message : String(err)}`];
  }
  const problems = result.errors.map((e) => e.message);
  for (const element of forbiddenElements) {
    if (new RegExp(`<${element}[\\s>/]`).test(document)) problems.push(`${element} is never part of a Series BDT document`);
  }
  return problems;
}

function businessProblems(t: BdtTerms): string[] {
  const problems: string[] = [];
  if (t.maturityDate <= t.issueDate) problems.push('Maturity must be after the Issue Date');
  if (!/^[1-9][0-9]*$/.test(t.denomination)) problems.push('Denomination must be a whole positive rupiah amount');
  if (t.interestType === 'ZERO_COUPON') {
    if (t.coupon) problems.push('a discount Series has no coupon terms');
    return problems;
  }
  if (!t.coupon) return [...problems, 'a fixed coupon Series needs its coupon terms'];
  if (!/^[0-9]+(\.[0-9]+)?$/.test(t.coupon.rate) || Number(t.coupon.rate) <= 0) problems.push('the coupon rate must be a positive percentage');
  if (t.coupon.firstCouponDate <= t.issueDate || t.coupon.firstCouponDate > t.maturityDate) {
    problems.push('the first coupon date must fall after the Issue Date and no later than Maturity');
  } else if (couponDates(t.coupon.firstCouponDate, t.maturityDate).at(-1) !== t.maturityDate) {
    problems.push('Maturity is not on the semi-annual coupon schedule from the first coupon date');
  }
  return problems;
}

/** `date` moved by whole months, the day kept or clamped to the month's last day. */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

/** Semi-annual payment dates from the first coupon date up to and including the first one on or after Maturity. */
export function couponDates(first: string, maturity: string): string[] {
  const dates = [first];
  while (dates.at(-1)! < maturity) dates.push(addMonths(first, 6 * dates.length));
  return dates;
}

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
/** One element; `content` is either escaped text or already-built child elements. */
const el = (name: string, ...content: string[]) => `<${name}>${content.join('')}</${name}>`;
const text = (name: string, value: string | number) => el(name, esc(String(value)));
const party = (name: string, roles: string[], type?: string, element = 'Party') =>
  el(element, text('PartyName', name), ...roles.map((r) => el('PartyRole', text('PartyRoleType', r))), type ? text('PartyType', type) : '');

function generate(t: BdtTerms): string {
  // Sandbox party mapping (spec §2.5): BI is a financial institution; for SBN the Republic is the simulated Issuer.
  const parties =
    t.issuer === 'BI'
      ? [party('Bank Indonesia', ['ISSUER', 'TOKENISATION_MANAGER', 'PLATFORM_OPERATOR'], 'FINANCIAL_INSTITUTION')]
      : [
          party('Bank Indonesia', ['TOKENISATION_MANAGER', 'PLATFORM_OPERATOR'], 'FINANCIAL_INSTITUTION'),
          party('Republic of Indonesia (simulated issuance)', ['ISSUER'], 'SOVEREIGN'),
        ];

  const issuance = el(
    'Issuance',
    el('SpecifiedDenomination', text('Value', t.denomination), text('AmountType', 'NOMINAL'), text('Currency', 'IDR')),
    text('SpecifiedCurrency', 'IDR'),
    text('IssueDate', t.issueDate),
    el(
      'DLTPlatform',
      text('Type', 'Hyperledger Besu'),
      text('Accessibility', 'PERMISSIONED'),
      text('Role', 'Registration, Clearing and Settlement'),
      el('Operator', party('Bank Indonesia', ['PLATFORM_OPERATOR'], undefined, 'Operator')),
      el('Identifier', text('Custom', t.dltPlatformIdentifier)),
    ),
    el('Redemption', text('RedemptionType', 'MATURITY'), text('FinalRedemptionPercentage', 100), el('RedemptionPaymentBasis', text('RedemptionPaymentBasisType', 'PAR'))),
    t.coupon
      ? el('RecordDate', text('ReferenceDateDescription', 'business days before each coupon payment date'), text('NumberOfDays', t.recordDateOffsetBusinessDays))
      : '',
  );

  let interest = text('InterestType', t.interestType);
  if (t.coupon) {
    const { rate, firstCouponDate } = t.coupon;
    const regularStart = addMonths(firstCouponDate, -6);
    const stub = t.issueDate < regularStart ? 'LONG' : t.issueDate > regularStart ? 'SHORT' : null;
    interest += el(
      'FixedRatePayment',
      text('InterestRate', rate),
      el(
        'InterestPayments',
        text('InterestPaymentFrequency', 'SEMIANNUALLY'),
        el('FirstPayment', text('PaymentDate', firstCouponDate), stub ? el('BrokenDateProvision', text('BrokenDateType', stub)) : ''),
        el('ScheduledPaymentDates', ...couponDates(firstCouponDate, t.maturityDate).map((d) => el('ScheduledPayment', text('PaymentDate', d)))),
      ),
      text('InterestCommencementDate', t.issueDate),
      text('DayCountFraction', 'ICMA_ACT/ACT'),
    );
  }

  const product = el(
    'Product',
    text('SecurityShortName', t.seriesCode),
    text('SecurityLongName', t.seriesName),
    el('SecurityIdentifierList', el('SecurityIdentifier', el('OtherIdentifier', text('Identifier', t.seriesCode), text('OtherIdentifierSchema', t.seriesCodeSchema)))),
    el('Maturity', text('MaturityType', 'FIXED'), text('MaturityDate', t.maturityDate)),
    el('InterestPayment', interest),
    el('BusinessDayCenter', text('CityCalendar', 'IDJA')),
    text('DLTBondIndicator', 'true'),
  );

  const information = el(
    'DocumentInformation',
    text('BDTVersion', bdtVersion),
    text('DocumentId', `${t.seriesCode}/terms-${t.termsVersion}`),
    text('DocumentVersion', t.termsVersion),
    text('DocumentDate', t.documentDate),
    text('DocumentStatus', 'PENDING'),
    el('DocumentContacts', text('Name', 'Bank Indonesia')),
    text('Disclaimer', 'RD & DFABI sandbox: simulated issuance, not an offer of securities.'),
  );

  return `<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:icma:xsd:ICMABondDataTaxonomy">${el(
    'ICMABondDataTaxonomy',
    information,
    el('IssuanceDataGroup', el('PartyGroup', ...parties), issuance, product),
  )}</Document>\n`;
}
