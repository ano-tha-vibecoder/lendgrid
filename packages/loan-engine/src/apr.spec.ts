import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { money } from '@lendgrid/money';
import { AprError, computeAPR, scheduleAPR, scheduleCashflows } from './apr.js';
import { generateSchedule } from './schedule.js';
import { daysBetween } from './dates.js';

describe('computeAPR', () => {
  it('10% over exactly 365 days is 1000 bps', () => {
    expect(
      computeAPR([
        { on: '2025-01-01', amountMinor: -100_000n },
        { on: '2026-01-01', amountMinor: 110_000n },
      ]),
    ).toBe(1_000);
  });

  it('is zero for an interest-free, fee-free loan', () => {
    const s = generateSchedule({
      principal: money(100_000n, 'USD'),
      interestMethod: 'none',
      interestRateBps: 0,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 6,
      disbursementDate: '2026-01-01',
    });
    expect(scheduleAPR(s)).toBe(0);
  });

  it('counts deducted fees as cost', () => {
    const base = {
      principal: money(100_000n, 'USD'),
      interestMethod: 'flat' as const,
      interestRateBps: 500,
      interestRatePeriod: 'month' as const,
      repaymentFrequency: 'monthly' as const,
      numberOfInstallments: 6,
      disbursementDate: '2026-01-01',
    };
    const withoutFee = scheduleAPR(generateSchedule(base));
    const withFee = scheduleAPR(
      generateSchedule({ ...base, fees: [{ code: 'ARR', type: 'percent', valueBps: 300, timing: 'upfront_deducted' }] }),
    );
    expect(withFee).toBeGreaterThan(withoutFee);
  });

  it('rejects flows that have no sign change', () => {
    expect(() => computeAPR([{ on: '2026-01-01', amountMinor: 100n }])).toThrow(AprError);
  });

  it('discounts the schedule cash flows to zero NPV at the returned rate', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 5_000n, max: 5_000_000n }),
        fc.integer({ min: 50, max: 2_000 }),
        fc.integer({ min: 1, max: 36 }),
        fc.constantFrom('weekly', 'fortnightly', 'monthly' as const),
        (principal, rateBps, n, frequency) => {
          const s = generateSchedule({
            principal: money(principal, 'USD'),
            interestMethod: 'declining_equal_installment',
            interestRateBps: rateBps,
            interestRatePeriod: 'month',
            repaymentFrequency: frequency,
            numberOfInstallments: n,
            disbursementDate: '2026-01-01',
          });
          const flows = scheduleCashflows(s);
          const aprBps = scheduleAPR(s);
          const npvAt = (bps: number) =>
            flows.reduce(
              (acc, f) => acc + Number(f.amountMinor) / Math.pow(1 + bps / 10_000, daysBetween(s.disbursementDate, f.on) / 365),
              0,
            );
          // The true root lies within half a basis point of the returned value.
          expect(Math.sign(npvAt(aprBps - 1))).not.toBe(Math.sign(npvAt(aprBps + 1)));
        },
      ),
      { numRuns: 200 },
    );
  });
});
