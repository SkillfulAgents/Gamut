const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
export function formatUsd(amount: number): string { return usd.format(amount) }
export function formatCents(cents: number): string { return formatUsd(cents / 100) }
export function formatCost(cost: number): string {
  if (cost > 0 && cost < 0.0001) return '<$0.0001'
  return cost > 0 && cost < 0.01 ? `$${cost.toFixed(4)}` : formatUsd(cost)
}
