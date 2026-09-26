import { addDays, addMonths, type BusinessDate } from './dates.js';

export type RatePeriod = 'month' | 'year';
export type TermUnit = 'day' | 'week' | 'month';

/** An exact rational number. Rates stay rational until the single rounding step. */
export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

/**
 * Length of one unit expressed as a fraction of a year.
 * Convention: a month is 1/12 year, a week 1/52, a day 1/365.
 * Validate this against design-partner contracts (docs/fixtures/partner-schedules).
 */
const UNIT_PER_YEAR: Record<TermUnit, bigint> = { month: 12n, week: 52n, day: 365n };

/**
 * Converts a quoted rate (basis points per month or per year) into the simple rate
 * for `count` units of `unit`. E.g. 10%/month over 1 week = 0.10 × 12/52.
 */
export function rateForPeriod(rateBps: number, ratePeriod: RatePeriod, unit: TermUnit, count: number): Rational {
  if (!Number.isSafeInteger(rateBps) || rateBps < 0) throw new RangeError(`Invalid rate: ${rateBps} bps`);
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`Invalid period count: ${count}`);
  const ratePeriodsPerYear = ratePeriod === 'month' ? 12n : 1n;
  // rate/ratePeriod × (count units) = bps/10000 × ratePeriodsPerYear × count / unitsPerYear
  return {
    num: BigInt(rateBps) * ratePeriodsPerYear * BigInt(count),
    den: 10_000n * UNIT_PER_YEAR[unit],
  };
}

export type RepaymentFrequency = 'weekly' | 'fortnightly' | 'monthly';

export const FREQUENCY_PERIOD: Record<RepaymentFrequency, { unit: TermUnit; count: number }> = {
  weekly: { unit: 'week', count: 1 },
  fortnightly: { unit: 'week', count: 2 },
  monthly: { unit: 'month', count: 1 },
};

/** Date that is `n` periods of `count` `unit`s after `start`. Always computed from the anchor to avoid drift. */
export function addPeriods(start: BusinessDate, unit: TermUnit, count: number, n: number): BusinessDate {
  switch (unit) {
    case 'day':
      return addDays(start, count * n);
    case 'week':
      return addDays(start, 7 * count * n);
    case 'month':
      return addMonths(start, count * n);
  }
}
