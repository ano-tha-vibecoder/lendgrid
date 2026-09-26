import { assertCurrency, minorUnits, type Currency } from './currency.js';
import { divRound, type RoundingMode } from './rounding.js';

/** An amount of money in integer minor units (e.g. cents). Never a float. */
export interface Money {
  readonly amountMinor: bigint;
  readonly currency: Currency;
}

export class CurrencyMismatchError extends Error {
  readonly code = 'CURRENCY_MISMATCH';
  constructor(a: Currency, b: Currency) {
    super(`Currency mismatch: ${a} vs ${b}`);
    this.name = 'CurrencyMismatchError';
  }
}

export class InvalidAmountError extends Error {
  readonly code = 'INVALID_AMOUNT';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAmountError';
  }
}

export function money(amountMinor: bigint, currency: Currency | string): Money {
  if (typeof amountMinor !== 'bigint') throw new InvalidAmountError('amountMinor must be a bigint');
  return Object.freeze({ amountMinor, currency: assertCurrency(currency) });
}

export function zero(currency: Currency | string): Money {
  return money(0n, currency);
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
}

export function add(a: Money, ...rest: Money[]): Money {
  let total = a.amountMinor;
  for (const m of rest) {
    assertSameCurrency(a, m);
    total += m.amountMinor;
  }
  return money(total, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amountMinor - b.amountMinor, a.currency);
}

export function negate(a: Money): Money {
  return money(-a.amountMinor, a.currency);
}

/** Sums a list of money values; `currency` is required so an empty list has a defined result. */
export function sum(values: readonly Money[], currency: Currency | string): Money {
  return values.reduce<Money>((acc, m) => add(acc, m), zero(currency));
}

/** Returns -1, 0 or 1. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);
  return a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : 0;
}

export function equals(a: Money, b: Money): boolean {
  return a.currency === b.currency && a.amountMinor === b.amountMinor;
}

export const isZero = (a: Money): boolean => a.amountMinor === 0n;
export const isNegative = (a: Money): boolean => a.amountMinor < 0n;
export const isPositive = (a: Money): boolean => a.amountMinor > 0n;

export function min(a: Money, b: Money): Money {
  return compare(a, b) <= 0 ? a : b;
}

export function max(a: Money, b: Money): Money {
  return compare(a, b) >= 0 ? a : b;
}

/**
 * Multiplies by the exact rational `numerator / denominator` and rounds once.
 * Use this for rates: 3.5% is `multiplyRatio(m, 350n, 10_000n)`.
 */
export function multiplyRatio(
  a: Money,
  numerator: bigint,
  denominator: bigint,
  rounding: RoundingMode = 'half_up',
): Money {
  return money(divRound(a.amountMinor * numerator, denominator, rounding), a.currency);
}

/**
 * Splits `a` into parts proportional to `ratios`, so that the parts sum to exactly `a`.
 * Leftover minor units go to the parts with the largest fractional remainders
 * (ties go to the earlier part).
 */
export function allocate(a: Money, ratios: readonly (bigint | number)[]): Money[] {
  if (ratios.length === 0) throw new InvalidAmountError('allocate requires at least one ratio');
  const weights = ratios.map((r) => {
    if (typeof r === 'number' && !Number.isSafeInteger(r)) {
      throw new InvalidAmountError(`Ratio must be an integer, got ${r}`);
    }
    const w = BigInt(r);
    if (w < 0n) throw new InvalidAmountError('Ratios must be non-negative');
    return w;
  });
  const totalWeight = weights.reduce((x, y) => x + y, 0n);
  if (totalWeight === 0n) throw new InvalidAmountError('Ratios must not all be zero');

  const negative = a.amountMinor < 0n;
  const total = negative ? -a.amountMinor : a.amountMinor;

  const shares = weights.map((w) => (total * w) / totalWeight);
  const remainders = weights.map((w, i) => ({ i, r: (total * w) % totalWeight }));
  let leftover = total - shares.reduce((x, y) => x + y, 0n);

  remainders.sort((x, y) => (x.r === y.r ? x.i - y.i : x.r > y.r ? -1 : 1));
  for (const { i } of remainders) {
    if (leftover === 0n) break;
    shares[i] = shares[i]! + 1n;
    leftover -= 1n;
  }
  return shares.map((s) => money(negative ? -s : s, a.currency));
}

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Parses a decimal string such as `"1250.00"` (the API wire format) into Money.
 * Rejects floats, exponents, separators, and more decimal places than the currency allows.
 */
export function parse(value: string, currency: Currency | string): Money {
  const cur = assertCurrency(currency);
  if (typeof value !== 'string') throw new InvalidAmountError('Amount must be a decimal string');
  const match = DECIMAL_RE.exec(value.trim());
  if (!match) throw new InvalidAmountError(`Invalid amount: "${value}"`);
  const [, sign, whole, frac = ''] = match;
  const digits = minorUnits(cur);
  if (frac.length > digits) {
    throw new InvalidAmountError(`Amount "${value}" has more than ${digits} decimal places for ${cur}`);
  }
  const minor = BigInt(whole! + frac.padEnd(digits, '0'));
  return money(sign ? -minor : minor, cur);
}

/** Formats as a plain decimal string with the currency's fixed decimal places, e.g. `"1250.00"`. */
export function toDecimalString(a: Money): string {
  const digits = minorUnits(a.currency);
  const negative = a.amountMinor < 0n;
  const abs = (negative ? -a.amountMinor : a.amountMinor).toString().padStart(digits + 1, '0');
  const whole = abs.slice(0, abs.length - digits);
  const frac = abs.slice(abs.length - digits);
  return `${negative ? '-' : ''}${whole}${digits > 0 ? `.${frac}` : ''}`;
}

/** Human display, e.g. `"USD 1,250.00"`. Not for storage or API payloads. */
export function format(a: Money): string {
  const [whole, frac] = toDecimalString(a).replace('-', '').split('.');
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${a.amountMinor < 0n ? '-' : ''}${a.currency} ${grouped}${frac ? `.${frac}` : ''}`;
}

/** API wire shape: `{ amount: "1250.00", currency: "USD" }`. */
export interface MoneyDto {
  amount: string;
  currency: string;
}

export function toDto(a: Money): MoneyDto {
  return { amount: toDecimalString(a), currency: a.currency };
}

export function fromDto(dto: MoneyDto): Money {
  return parse(dto.amount, dto.currency);
}
