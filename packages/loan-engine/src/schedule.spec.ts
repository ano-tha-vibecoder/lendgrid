import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { money, toDecimalString } from '@lendgrid/money';
import { generateSchedule, ScheduleInputError, type ScheduleInput } from './schedule.js';
import { addMonths } from './dates.js';

const usd = (minor: bigint) => money(minor, 'USD');
const rows = (s: ReturnType<typeof generateSchedule>) =>
  s.installments.map((i) => [
    i.dueOn,
    toDecimalString(i.principalDue),
    toDecimalString(i.interestDue),
    toDecimalString(i.feeDue),
    toDecimalString(i.totalDue),
  ]);

describe('generateSchedule: worked examples', () => {
  it('flat, 10%/month, 4 monthly, month-end dates clamp', () => {
    const s = generateSchedule({
      principal: usd(100_000n),
      interestMethod: 'flat',
      interestRateBps: 1_000,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 4,
      disbursementDate: '2026-01-31',
    });
    expect(rows(s)).toEqual([
      ['2026-02-28', '250.00', '100.00', '0.00', '350.00'],
      ['2026-03-31', '250.00', '100.00', '0.00', '350.00'],
      ['2026-04-30', '250.00', '100.00', '0.00', '350.00'],
      ['2026-05-31', '250.00', '100.00', '0.00', '350.00'],
    ]);
    expect(toDecimalString(s.totals.repayable)).toBe('1400.00');
  });

  it('declining equal instalment (annuity), 10%/month, 4 monthly', () => {
    // PMT = 1000 × 0.1 / (1 − 1.1^−4) = 315.4708 → 315.47
    const s = generateSchedule({
      principal: usd(100_000n),
      interestMethod: 'declining_equal_installment',
      interestRateBps: 1_000,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 4,
      disbursementDate: '2026-03-01',
    });
    expect(rows(s)).toEqual([
      ['2026-04-01', '215.47', '100.00', '0.00', '315.47'],
      ['2026-05-01', '237.02', '78.45', '0.00', '315.47'],
      ['2026-06-01', '260.72', '54.75', '0.00', '315.47'],
      ['2026-07-01', '286.79', '28.68', '0.00', '315.47'],
    ]);
  });

  it('declining equal principal, 60%/year, 3 monthly', () => {
    const s = generateSchedule({
      principal: usd(120_000n),
      interestMethod: 'declining_equal_principal',
      interestRateBps: 6_000,
      interestRatePeriod: 'year',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 3,
      disbursementDate: '2026-01-10',
    });
    expect(rows(s)).toEqual([
      ['2026-02-10', '400.00', '60.00', '0.00', '460.00'],
      ['2026-03-10', '400.00', '40.00', '0.00', '440.00'],
      ['2026-04-10', '400.00', '20.00', '0.00', '420.00'],
    ]);
  });

  it('bullet, 36%/year for 6 months (agri harvest loan)', () => {
    const s = generateSchedule({
      principal: usd(50_000n),
      interestMethod: 'flat',
      interestRateBps: 3_600,
      interestRatePeriod: 'year',
      repaymentFrequency: 'bullet',
      term: { count: 6, unit: 'month' },
      disbursementDate: '2026-10-15',
    });
    expect(rows(s)).toEqual([['2027-04-15', '500.00', '90.00', '0.00', '590.00']]);
  });

  it('weekly flat with a monthly quoted rate; last instalment absorbs rounding', () => {
    // 1000 × 10% × 12/52 × 4 = 92.3077 → 92.31 = 23.08 × 3 + 23.07
    const s = generateSchedule({
      principal: usd(100_000n),
      interestMethod: 'flat',
      interestRateBps: 1_000,
      interestRatePeriod: 'month',
      repaymentFrequency: 'weekly',
      numberOfInstallments: 4,
      disbursementDate: '2026-09-01',
    });
    expect(rows(s)).toEqual([
      ['2026-09-08', '250.00', '23.08', '0.00', '273.08'],
      ['2026-09-15', '250.00', '23.08', '0.00', '273.08'],
      ['2026-09-22', '250.00', '23.08', '0.00', '273.08'],
      ['2026-09-29', '250.00', '23.07', '0.00', '273.07'],
    ]);
  });

  it('fees: deducted, added to first instalment, and amortised', () => {
    const s = generateSchedule({
      principal: usd(100_000n),
      interestMethod: 'none',
      interestRateBps: 0,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 4,
      disbursementDate: '2026-01-01',
      fees: [
        { code: 'ARR', type: 'percent', valueBps: 300, timing: 'upfront_deducted' },
        { code: 'ADMIN', type: 'fixed', amountMinor: 1_000n, timing: 'upfront_added' },
        { code: 'INS', type: 'percent', valueBps: 100, timing: 'amortised' },
      ],
    });
    expect(toDecimalString(s.netDisbursed)).toBe('970.00');
    expect(s.installments.map((i) => toDecimalString(i.feeDue))).toEqual(['12.50', '2.50', '2.50', '2.50']);
    expect(toDecimalString(s.totals.fees)).toBe('50.00');
    // Deducted fees are not repaid; they were never disbursed.
    expect(toDecimalString(s.totals.repayable)).toBe('1020.00');
  });

  it('grace periods push the first due date out', () => {
    const s = generateSchedule({
      principal: usd(30_000n),
      interestMethod: 'flat',
      interestRateBps: 500,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 3,
      gracePeriods: 2,
      disbursementDate: '2026-01-15',
    });
    expect(s.installments.map((i) => i.dueOn)).toEqual(['2026-04-15', '2026-05-15', '2026-06-15']);
    // Grace is interest-free: interest is charged for 3 periods, not 5.
    expect(toDecimalString(s.totals.interest)).toBe('45.00');
  });

  it('re-amortises when a rounded fixed payment would clear the loan early (regression)', () => {
    // 100.00 at 17.68%/month over 47 months: rounding 17.6896… up to 17.69 compounds ~11,900×, so a
    // fixed payment clears the loan at instalment 46 and leaves instalment 47 empty.
    const s = generateSchedule({
      principal: usd(10_000n),
      interestMethod: 'declining_equal_installment',
      interestRateBps: 1_768,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 47,
      disbursementDate: '2026-01-01',
    });
    expect(s.installments).toHaveLength(47);
    expect(new Set(s.installments.map((i) => toDecimalString(i.totalDue)))).toEqual(new Set(['17.68', '17.69']));
    expect(s.installments.at(-1)!.closingPrincipal.amountMinor).toBe(0n);
  });

  it('rejects invalid input', () => {
    const base: ScheduleInput = {
      principal: usd(1_000n),
      interestMethod: 'flat',
      interestRateBps: 100,
      interestRatePeriod: 'month',
      repaymentFrequency: 'monthly',
      numberOfInstallments: 2,
      disbursementDate: '2026-01-01',
    };
    expect(() => generateSchedule({ ...base, principal: usd(0n) })).toThrow(ScheduleInputError);
    expect(() => generateSchedule({ ...base, numberOfInstallments: 0 })).toThrow(ScheduleInputError);
    expect(() => generateSchedule({ ...base, interestRateBps: -1 })).toThrow(ScheduleInputError);
    expect(() => generateSchedule({ ...base, interestMethod: 'none' })).toThrow(ScheduleInputError);
    expect(() => generateSchedule({ ...base, disbursementDate: '2026-02-30' })).toThrow(RangeError);
    expect(() =>
      generateSchedule({ ...base, fees: [{ code: 'X', type: 'percent', valueBps: 10_000, timing: 'upfront_deducted' }] }),
    ).toThrow(ScheduleInputError);
  });
});

describe('generateSchedule: invariants', () => {
  const inputArb: fc.Arbitrary<ScheduleInput> = fc
    .record({
      principal: fc.bigInt({ min: 1n, max: 10_000_000_00n }),
      method: fc.constantFrom('flat', 'declining_equal_installment', 'declining_equal_principal', 'none' as const),
      rateBps: fc.integer({ min: 0, max: 3_000 }),
      ratePeriod: fc.constantFrom('month', 'year' as const),
      frequency: fc.constantFrom('weekly', 'fortnightly', 'monthly', 'bullet' as const),
      n: fc.integer({ min: 1, max: 60 }),
      grace: fc.integer({ min: 0, max: 3 }),
      rounding: fc.constantFrom('half_up', 'half_even', 'down', 'up' as const),
      amortisedFeeBps: fc.integer({ min: 0, max: 500 }),
      day: fc.integer({ min: 0, max: 3650 }),
    })
    .map((r): ScheduleInput => {
      const base = {
        principal: usd(r.principal),
        interestMethod: r.method,
        interestRateBps: r.method === 'none' ? 0 : r.rateBps,
        interestRatePeriod: r.ratePeriod,
        disbursementDate: addMonths('2020-01-01', Math.floor(r.day / 30)),
        rounding: r.rounding,
        fees: [{ code: 'INS', type: 'percent' as const, valueBps: r.amortisedFeeBps, timing: 'amortised' as const }],
      };
      return r.frequency === 'bullet'
        ? { ...base, repaymentFrequency: 'bullet', term: { count: r.n, unit: 'week' } }
        : { ...base, repaymentFrequency: r.frequency, numberOfInstallments: r.n, gracePeriods: r.grace };
    });

  it('principal repaid equals principal lent; nothing negative; balances chain to zero', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const s = generateSchedule(input);
        const P = input.principal.amountMinor;
        let principalSum = 0n;
        let totalSum = 0n;
        let prevClosing = P;
        let prevDue = input.disbursementDate;
        for (const i of s.installments) {
          expect(i.principalDue.amountMinor).toBeGreaterThanOrEqual(0n);
          expect(i.interestDue.amountMinor).toBeGreaterThanOrEqual(0n);
          expect(i.feeDue.amountMinor).toBeGreaterThanOrEqual(0n);
          expect(i.openingPrincipal.amountMinor).toBe(prevClosing);
          expect(i.closingPrincipal.amountMinor).toBe(i.openingPrincipal.amountMinor - i.principalDue.amountMinor);
          expect(i.totalDue.amountMinor).toBe(i.principalDue.amountMinor + i.interestDue.amountMinor + i.feeDue.amountMinor);
          expect(i.dueOn > prevDue).toBe(true);
          principalSum += i.principalDue.amountMinor;
          totalSum += i.totalDue.amountMinor;
          prevClosing = i.closingPrincipal.amountMinor;
          prevDue = i.dueOn;
        }
        expect(principalSum).toBe(P);
        expect(prevClosing).toBe(0n);
        expect(s.totals.repayable.amountMinor).toBe(totalSum);
      }),
      { numRuns: 500 },
    );
  });

  it('annuity instalments are level (or re-amortised) and never zero', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 10_000n, max: 10_000_000_00n }),
        fc.integer({ min: 1, max: 2_000 }),
        fc.integer({ min: 2, max: 48 }),
        (principal, rateBps, n) => {
          const s = generateSchedule({
            principal: usd(principal),
            interestMethod: 'declining_equal_installment',
            interestRateBps: rateBps,
            interestRatePeriod: 'month',
            repaymentFrequency: 'monthly',
            numberOfInstallments: n,
            disbursementDate: '2026-01-01',
          });
          const totals = s.installments.map((i) => i.totalDue.amountMinor);
          totals.forEach((t) => expect(t).toBeGreaterThan(0n));
          const nonFinal = totals.slice(0, -1);
          if (nonFinal.every((t) => t === nonFinal[0])) {
            // Fixed payment: each period contributes at most 1 minor unit of rounding (payment + interest),
            // compounded to the last instalment: bound = sum of (1+r)^k for k < n.
            const r = rateBps / 10_000;
            const bound = BigInt(Math.ceil((Math.pow(1 + r, n) - 1) / r));
            const drift = totals.at(-1)! - nonFinal[0]!;
            expect(drift < 0n ? -drift : drift).toBeLessThanOrEqual(bound);
          } else {
            // Re-amortised fallback: each payment is within half a unit of the exact annuity on the
            // remaining balance, and the last also absorbs residual rounding, so they stay within a few units.
            const spread = totals.reduce((m, t) => (t > m ? t : m)) - totals.reduce((m, t) => (t < m ? t : m));
            expect(spread).toBeLessThanOrEqual(3n);
          }
        },
      ),
    );
  });
});
