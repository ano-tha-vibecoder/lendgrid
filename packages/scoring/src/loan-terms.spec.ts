import { describe, expect, it } from 'vitest';
import { ScorecardCurrencyError, scorecardLoan } from './loan-terms.js';

const base = { currency: 'USD', amountMinor: 50_000n, interestRatePeriod: 'month' as const, interestRateBps: 1000, percentFeesBps: [300] };

describe('scorecardLoan', () => {
  it('passes monthly products through', () => {
    expect(scorecardLoan({ ...base, term: 6, termUnit: 'month' })).toEqual({ amount: 500, term: 6, rate: 10, fee: 3 });
  });
  it('rounds weekly and daily terms up to whole months, within 1–24', () => {
    expect(scorecardLoan({ ...base, term: 8, termUnit: 'week' }).term).toBe(2);
    expect(scorecardLoan({ ...base, term: 13, termUnit: 'week' }).term).toBe(3);
    expect(scorecardLoan({ ...base, term: 4, termUnit: 'week' }).term).toBe(1);
    expect(scorecardLoan({ ...base, term: 900, termUnit: 'day' }).term).toBe(24);
  });
  it('converts annual rates to monthly and sums percent fees', () => {
    expect(scorecardLoan({ ...base, term: 6, termUnit: 'month', interestRatePeriod: 'year', interestRateBps: 6000, percentFeesBps: [200, 150] })).toMatchObject({ rate: 5, fee: 3.5 });
  });
  it('refuses non-USD amounts rather than scoring them against dollar thresholds', () => {
    expect(() => scorecardLoan({ ...base, currency: 'ZWG', term: 6, termUnit: 'month' })).toThrow(ScorecardCurrencyError);
  });
});
