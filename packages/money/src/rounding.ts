/**
 * Rounding modes for integer division. `half_up` rounds ties away from zero
 * and is the platform default (see docs/03-ARCHITECTURE.md §5.1).
 */
export type RoundingMode = 'half_up' | 'half_even' | 'down' | 'up';

/**
 * Divides two bigints and rounds the quotient to an integer using `mode`.
 * `down` truncates toward zero; `up` rounds away from zero.
 */
export function divRound(numerator: bigint, denominator: bigint, mode: RoundingMode = 'half_up'): bigint {
  if (denominator === 0n) throw new RangeError('Division by zero');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const negative = numerator < 0n;
  const absN = negative ? -numerator : numerator;
  const q = absN / denominator;
  const r = absN % denominator;
  let result = q;
  if (r !== 0n) {
    const twice = r * 2n;
    switch (mode) {
      case 'down':
        break;
      case 'up':
        result = q + 1n;
        break;
      case 'half_up':
        if (twice >= denominator) result = q + 1n;
        break;
      case 'half_even':
        if (twice > denominator || (twice === denominator && q % 2n === 1n)) result = q + 1n;
        break;
    }
  }
  return negative ? -result : result;
}
