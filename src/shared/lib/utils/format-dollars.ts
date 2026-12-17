/** Dollars as people read a price or a limit: whole amounts bare ("$20"), otherwise with cents ("$7.50"). */
export function formatDollars(usd: number): string {
  return usd.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(usd) ? 0 : 2 })
}
