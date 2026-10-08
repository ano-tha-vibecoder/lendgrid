import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { toDecimalString } from '@lendgrid/money';
import { ageArrears, bucketFor, isPenaltyDate, penaltyDue, type PenaltyRuleMinor } from './arrears.js';
import { addDays, addMonths, daysBetween } from './dates.js';

const i = (seq: number, dueOn: string, outstandingMinor: bigint) => ({ seq, dueOn, outstandingMinor });

describe('ageArrears', () => {
  it('counts from the oldest unpaid instalment; due today is not overdue', () => {
    const sched = [i(1, '2026-01-31', 0n), i(2, '2026-02-28', 5_500n), i(3, '2026-03-31', 5_500n)];
    expect(ageArrears(sched, '2026-02-28')).toEqual({ daysPastDue: 0, bucket: '0', oldestDueOn: null, overdueMinor: 0n });
    expect(ageArrears(sched, '2026-03-01')).toMatchObject({ daysPastDue: 1, bucket: '1-7', oldestDueOn: '2026-02-28', overdueMinor: 5_500n });
    expect(ageArrears(sched, '2026-04-01')).toMatchObject({ daysPastDue: 32, bucket: '31-60', overdueMinor: 11_000n });
  });

  it('crosses month ends, a leap day and the year end by calendar days', () => {
    expect(ageArrears([i(1, '2028-02-28', 1n)], '2028-03-01').daysPastDue).toBe(2); // 2028 is a leap year
    expect(ageArrears([i(1, '2027-02-28', 1n)], '2027-03-01').daysPastDue).toBe(1);
    expect(ageArrears([i(1, '2026-12-31', 1n)], '2027-01-31').daysPastDue).toBe(31);
    expect(ageArrears([i(1, '2026-01-31', 1n)], '2026-05-01')).toMatchObject({ daysPastDue: 90, bucket: '61-90' });
    expect(ageArrears([i(1, '2026-01-31', 1n)], '2026-05-02')).toMatchObject({ daysPastDue: 91, bucket: '90+' });
  });

  it('buckets at the documented boundaries', () => {
    expect([0, 1, 7, 8, 30, 31, 60, 61, 90, 91, 400].map(bucketFor)).toEqual(['0', '1-7', '1-7', '8-30', '8-30', '31-60', '31-60', '61-90', '61-90', '90+', '90+']);
  });

  it('property: one more day without payment adds exactly one day past due', () => {
    const date = fc.integer({ min: 0, max: 3_000 }).map((n) => addDays('2025-01-01', n));
    fc.assert(
      fc.property(fc.array(fc.tuple(date, fc.bigInt({ min: 0n, max: 100_000n })), { minLength: 1, maxLength: 12 }), date, (rows, asOf) => {
        const sched = rows.map(([d, o], k) => i(k + 1, d, o));
        const today = ageArrears(sched, asOf);
        const tomorrow = ageArrears(sched, addDays(asOf, 1));
        if (today.oldestDueOn !== null) expect(tomorrow.daysPastDue).toBe(today.daysPastDue + 1);
        expect(today.daysPastDue).toBe(today.oldestDueOn ? daysBetween(today.oldestDueOn, asOf) : 0);
        expect(tomorrow.overdueMinor >= today.overdueMinor).toBe(true);
      }),
    );
  });
});

const pct = (over: Partial<Extract<PenaltyRuleMinor, { type: 'percent_of_arrears' }>> = {}): PenaltyRuleMinor => ({
  type: 'percent_of_arrears', valueBps: 500, per: 'month', graceDays: 3, capBpsOfPrincipal: null, ...over,
});
const ctx = (over: Partial<Parameters<typeof penaltyDue>[1]> = {}) => ({
  currency: 'USD' as const, principalMinor: 100_000n, oldestDueOn: '2026-01-31', overdueBaseMinor: 20_000n, chargedMinor: 0n, ...over,
});

describe('penalties', () => {
  it('charges the first day after grace, then each calendar month (clamped at month end)', () => {
    const r = pct();
    expect(isPenaltyDate(r, '2026-01-31', '2026-02-03')).toBe(false); // grace: 1–3 Feb
    expect(isPenaltyDate(r, '2026-01-31', '2026-02-04')).toBe(true);
    expect(isPenaltyDate(r, '2026-01-31', '2026-02-05')).toBe(false);
    expect(isPenaltyDate(r, '2026-01-31', '2026-03-04')).toBe(true);
    expect(isPenaltyDate({ per: 'month', graceDays: 0 }, '2026-01-30', '2026-02-28')).toBe(true); // 31 Jan + 1 month
    expect(isPenaltyDate({ per: 'month', graceDays: 0 }, '2026-01-30', '2026-03-31')).toBe(true);
    expect(isPenaltyDate({ per: 'week', graceDays: 0 }, '2026-02-25', '2026-03-05')).toBe(true); // 26 Feb, 5 Mar
    expect(isPenaltyDate({ per: 'day', graceDays: 2 }, '2026-02-27', '2026-03-02')).toBe(true);
  });

  it('percent of the overdue base, rounded half up; fixed amounts as given; nothing when current', () => {
    expect(toDecimalString(penaltyDue(pct(), ctx({ overdueBaseMinor: 12_345n }), '2026-02-04'))).toBe('6.17');
    expect(toDecimalString(penaltyDue({ type: 'fixed', amountMinor: 250n, per: 'week', graceDays: 0, capBpsOfPrincipal: null }, ctx(), '2026-02-01'))).toBe('2.50');
    expect(penaltyDue(pct(), ctx({ oldestDueOn: null }), '2026-02-04').amountMinor).toBe(0n);
    expect(penaltyDue(null, ctx(), '2026-02-04').amountMinor).toBe(0n);
  });

  it('never goes past the cap', () => {
    const capped = pct({ per: 'day', graceDays: 0, capBpsOfPrincipal: 1_500 }); // cap US$150 on US$1,000
    expect(penaltyDue(capped, ctx({ chargedMinor: 14_500n }), '2026-02-10').amountMinor).toBe(500n);
    expect(penaltyDue(capped, ctx({ chargedMinor: 15_000n }), '2026-02-10').amountMinor).toBe(0n);
  });

  it('property: charging every day of an episode never exceeds the cap, and charges only on period dates', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'day' | 'week' | 'month'>('day', 'week', 'month'), fc.integer({ min: 0, max: 10 }), fc.integer({ min: 1, max: 2_000 }),
        fc.integer({ min: 0, max: 5_000 }), fc.integer({ min: 1, max: 200 }),
        (per, graceDays, valueBps, capBps, days) => {
          const rule = pct({ per, graceDays, valueBps, capBpsOfPrincipal: capBps });
          let charged = 0n;
          let charges = 0;
          for (let d = 1; d <= days; d++) {
            const asOf = addDays('2026-01-31', d);
            const c = penaltyDue(rule, ctx({ chargedMinor: charged }), asOf).amountMinor;
            if (c > 0n) {
              charges += 1;
              expect(isPenaltyDate(rule, '2026-01-31', asOf)).toBe(true);
            }
            charged += c;
          }
          expect(charged <= (100_000n * BigInt(capBps)) / 10_000n).toBe(true);
          if (per === 'month') expect(charges).toBeLessThanOrEqual(Math.ceil(days / 28) + 1);
        },
      ),
    );
  });

  it('monthly dates follow addMonths from the first charge', () => {
    const first = addDays('2026-01-31', 4);
    for (let k = 0; k < 14; k++) expect(isPenaltyDate(pct(), '2026-01-31', addMonths(first, k))).toBe(true);
  });
});
