/**
 * Raw ledger units (scale 4, spec §2.7) as rupiah, full form with Indonesian grouping (DESIGN.md §7): BigInt arithmetic,
 * never floats. Decimals appear only when the amount has a fraction of a rupiah.
 */
export function formatRupiah(raw: string): string {
  const value = BigInt(raw);
  const units = value < 0n ? -value : value;
  const rupiah = (units / 10000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const fraction = units % 10000n ? `,${(units % 10000n).toString().padStart(4, '0').replace(/0+$/, '').padEnd(2, '0')}` : '';
  return `${value < 0n ? '−' : ''}Rp ${rupiah}${fraction}`;
}

/**
 * A rupiah amount typed with Indonesian grouping ("100.000" or "1.250,50") as raw ledger units, or null when it is not a
 * positive amount in whole sen (spec §2.7). String arithmetic only, so large amounts stay exact.
 */
export function rupiahToRaw(text: string): string | null {
  const match = /^(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const raw = BigInt(`${match[1]!.replaceAll('.', '')}${(match[2] ?? '').padEnd(2, '0')}00`);
  return raw > 0n ? raw.toString() : null;
}

/** A typed Garuda limit as raw ledger units: empty means not active ('0'); otherwise as rupiahToRaw. */
export function limitToRaw(text: string): string | null {
  return text.trim() === '' ? '0' : rupiahToRaw(text);
}

/** A Nominal typed with Indonesian grouping ("1.000.000") as whole rupiah, or null when it is not a positive whole amount. */
export function nominalFromText(text: string): string | null {
  const raw = rupiahToRaw(text);
  return raw?.endsWith('0000') ? raw.slice(0, -4) : null;
}

/** A Nominal (whole rupiah, as the backend gives it) in full form. */
export function formatNominal(rupiah: string): string {
  return formatRupiah(`${rupiah}0000`);
}

/** A business date as the backend gives it (`2026-12-21`), shown as `21 Dec 2026` (DESIGN.md §7, WIB). */
export function formatDate(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }).format(new Date(`${date}T00:00:00+07:00`));
}

/** An RD transfer's place in the payment queue: every urgent one goes first, then priority 1 to 9. */
export const formatPlace = (t: { urgent?: boolean; priority?: number }) => `${t.urgent ? 'Urgent' : 'Normal'}, priority ${t.priority ?? 5}`;
