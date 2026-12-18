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
