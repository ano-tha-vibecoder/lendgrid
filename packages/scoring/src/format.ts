// Ported from LendGrid-demo/src/lib. Keep the two in step: same rules, same results.
/** Display helpers used in reason and warning text. */
export function fmt(n: number, digits = 0): string {
  return (Number.isFinite(n) ? n : 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function usd(n: number, digits = 0): string {
  return `US$${fmt(n, digits)}`;
}
