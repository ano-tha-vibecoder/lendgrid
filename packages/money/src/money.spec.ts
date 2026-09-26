import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  add,
  allocate,
  compare,
  CurrencyMismatchError,
  divRound,
  format,
  fromDto,
  InvalidAmountError,
  money,
  multiplyRatio,
  parse,
  subtract,
  sum,
  toDecimalString,
  toDto,
  UnsupportedCurrencyError,
} from './index.js';

const usd = (n: bigint) => money(n, 'USD');

describe('construction', () => {
  it('rejects unknown currencies', () => {
    expect(() => money(1n, 'EUR')).toThrow(UnsupportedCurrencyError);
  });

  it('rejects non-bigint amounts', () => {
    expect(() => money(1 as unknown as bigint, 'USD')).toThrow(InvalidAmountError);
  });

  it('is immutable', () => {
    const m = usd(100n);
    expect(Object.isFrozen(m)).toBe(true);
  });
});

describe('arithmetic', () => {
  it('adds and subtracts same-currency amounts', () => {
    expect(add(usd(150n), usd(25n), usd(-5n)).amountMinor).toBe(170n);
    expect(subtract(usd(150n), usd(200n)).amountMinor).toBe(-50n);
  });

  it('never mixes currencies', () => {
    expect(() => add(usd(1n), money(1n, 'ZWG'))).toThrow(CurrencyMismatchError);
    expect(() => compare(usd(1n), money(1n, 'ZWG'))).toThrow(CurrencyMismatchError);
  });

  it('sums an empty list to zero of the given currency', () => {
    expect(sum([], 'ZWG')).toEqual(money(0n, 'ZWG'));
  });

  it('multiplies by a rate with half-up rounding', () => {
    // 3.5% of 10.10 = 0.3535 -> 0.35
    expect(multiplyRatio(usd(1010n), 350n, 10_000n).amountMinor).toBe(35n);
    // 5% of 0.50 = 0.025 -> 0.03 (tie rounds up)
    expect(multiplyRatio(usd(50n), 500n, 10_000n).amountMinor).toBe(3n);
  });
});

describe('divRound', () => {
  it.each([
    [5n, 2n, 'half_up', 3n],
    [-5n, 2n, 'half_up', -3n],
    [5n, 2n, 'half_even', 2n],
    [7n, 2n, 'half_even', 4n],
    [7n, 3n, 'down', 2n],
    [-7n, 3n, 'down', -2n],
    [7n, 3n, 'up', 3n],
    [-7n, 3n, 'up', -3n],
    [6n, -4n, 'half_up', -2n],
  ] as const)('%s / %s (%s) = %s', (n, d, mode, expected) => {
    expect(divRound(n, d, mode)).toBe(expected);
  });

  it('throws on division by zero', () => {
    expect(() => divRound(1n, 0n)).toThrow(RangeError);
  });
});

describe('parse / format', () => {
  it.each([
    ['1250.00', 125000n],
    ['1250', 125000n],
    ['0.5', 50n],
    ['-3.07', -307n],
    ['0', 0n],
  ])('parses %s', (input, minor) => {
    expect(parse(input, 'USD').amountMinor).toBe(minor);
  });

  it.each(['1.234', '1e3', '1,000.00', '', '.5', 'abc', '1.'])('rejects %s', (input) => {
    expect(() => parse(input, 'USD')).toThrow(InvalidAmountError);
  });

  it('formats decimal strings', () => {
    expect(toDecimalString(usd(125000n))).toBe('1250.00');
    expect(toDecimalString(usd(5n))).toBe('0.05');
    expect(toDecimalString(usd(-5n))).toBe('-0.05');
    expect(format(usd(123456789n))).toBe('USD 1,234,567.89');
    expect(format(money(-100n, 'ZWG'))).toBe('-ZWG 1.00');
  });

  it('round-trips through the API DTO', () => {
    expect(toDto(usd(30000n))).toEqual({ amount: '300.00', currency: 'USD' });
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), (n) => {
        expect(fromDto(toDto(usd(n))).amountMinor).toBe(n);
      }),
    );
  });
});

describe('allocate', () => {
  it('splits 100.00 three ways without losing a cent', () => {
    expect(allocate(usd(10000n), [1, 1, 1]).map((m) => m.amountMinor)).toEqual([3334n, 3333n, 3333n]);
  });

  it('gives leftovers to the largest fractional remainders', () => {
    // 0.05 split 30/70 = 1.5 / 3.5 -> both have remainder .5; tie goes to earlier part
    expect(allocate(usd(5n), [30, 70]).map((m) => m.amountMinor)).toEqual([2n, 3n]);
    // 10 split 1:2:2 = 2, 4, 4 exactly
    expect(allocate(usd(10n), [1, 2, 2]).map((m) => m.amountMinor)).toEqual([2n, 4n, 4n]);
  });

  it('handles negative amounts and zero weights', () => {
    expect(allocate(usd(-100n), [1, 0, 1]).map((m) => m.amountMinor)).toEqual([-50n, 0n, -50n]);
  });

  it('rejects invalid ratios', () => {
    expect(() => allocate(usd(1n), [])).toThrow(InvalidAmountError);
    expect(() => allocate(usd(1n), [0, 0])).toThrow(InvalidAmountError);
    expect(() => allocate(usd(1n), [-1, 2])).toThrow(InvalidAmountError);
    expect(() => allocate(usd(1n), [0.5, 0.5])).toThrow(InvalidAmountError);
  });

  it('always sums exactly to the original and stays within 1 unit of the exact share', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }),
        fc.array(fc.integer({ min: 0, max: 10_000 }), { minLength: 1, maxLength: 20 }).filter((r) => r.some((x) => x > 0)),
        (amount, ratios) => {
          const parts = allocate(usd(amount), ratios);
          expect(parts.reduce((s, p) => s + p.amountMinor, 0n)).toBe(amount);
          const total = BigInt(ratios.reduce((a, b) => a + b, 0));
          parts.forEach((p, i) => {
            const exactTimesTotal = amount * BigInt(ratios[i]!);
            const diff = p.amountMinor * total - exactTimesTotal;
            expect(diff < 0n ? -diff : diff).toBeLessThan(total);
          });
        },
      ),
    );
  });
});
