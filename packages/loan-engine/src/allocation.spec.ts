import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { money, toDecimalString } from '@lendgrid/money';
import {
  allocatePayment,
  AllocationError,
  DEFAULT_ALLOCATION_ORDER,
  type Component,
  type LoanState,
  type OutstandingInstallment,
} from './allocation.js';

const inst = (seq: number, dueOn: string, penalty: bigint, fee: bigint, interest: bigint, principal: bigint): OutstandingInstallment => ({
  seq,
  dueOn,
  outstanding: { penalty, fee, interest, principal },
});

const loan: LoanState = {
  currency: 'USD',
  installments: [
    inst(1, '2026-02-01', 500n, 0n, 10_000n, 25_000n),
    inst(2, '2026-03-01', 0n, 0n, 10_000n, 25_000n),
    inst(3, '2026-04-01', 0n, 0n, 10_000n, 25_000n),
  ],
};

const summary = (a: ReturnType<typeof allocatePayment>) => ({
  lines: a.lines.map((l) => `${l.seq}:${l.component}:${toDecimalString(l.amount)}`),
  overpayment: toDecimalString(a.overpayment),
});

describe('allocatePayment', () => {
  it('settles the oldest instalment first in penalty → fee → interest → principal order', () => {
    const a = allocatePayment(loan, money(40_000n, 'USD'), { asOf: '2026-03-05' });
    expect(summary(a)).toEqual({
      lines: ['1:penalty:5.00', '1:interest:100.00', '1:principal:250.00', '2:interest:45.00'],
      overpayment: '0.00',
    });
    expect(toDecimalString(a.byComponent.interest)).toBe('145.00');
  });

  it('component_first pays all due interest before any principal', () => {
    const a = allocatePayment(loan, money(40_000n, 'USD'), { asOf: '2026-03-05', strategy: 'component_first' });
    expect(summary(a).lines).toEqual(['1:penalty:5.00', '1:interest:100.00', '2:interest:100.00', '1:principal:195.00']);
  });

  it('holds excess as overpayment by default, or prepays future instalments on request', () => {
    const pay = money(80_000n, 'USD');
    expect(summary(allocatePayment(loan, pay, { asOf: '2026-02-15' })).overpayment).toBe('445.00');
    const prepaid = allocatePayment(loan, pay, { asOf: '2026-02-15', excess: 'prepay_future' });
    expect(summary(prepaid)).toEqual({
      lines: ['1:penalty:5.00', '1:interest:100.00', '1:principal:250.00', '2:interest:100.00', '2:principal:250.00', '3:interest:95.00'],
      overpayment: '0.00',
    });
  });

  it('honours a custom allocation order', () => {
    const a = allocatePayment(loan, money(1_000n, 'USD'), { order: ['principal', 'interest', 'fee', 'penalty'] });
    expect(summary(a).lines).toEqual(['1:principal:10.00']);
  });

  it('rejects bad input', () => {
    expect(() => allocatePayment(loan, money(100n, 'ZWG'))).toThrow(AllocationError);
    expect(() => allocatePayment(loan, money(0n, 'USD'))).toThrow(AllocationError);
    expect(() => allocatePayment(loan, money(1n, 'USD'), { order: ['penalty', 'fee', 'interest'] })).toThrow(AllocationError);
    expect(() => allocatePayment(loan, money(1n, 'USD'), { order: ['penalty', 'fee', 'fee', 'principal'] })).toThrow(
      AllocationError,
    );
  });

  it('conserves money and never over-allocates a component', () => {
    const component = fc.bigInt({ min: 0n, max: 100_000n });
    const instArb = fc.record({ penalty: component, fee: component, interest: component, principal: component });
    fc.assert(
      fc.property(
        fc.array(instArb, { minLength: 1, maxLength: 12 }),
        fc.bigInt({ min: 1n, max: 2_000_000n }),
        fc.shuffledSubarray([...DEFAULT_ALLOCATION_ORDER], { minLength: 4, maxLength: 4 }),
        fc.constantFrom('installment_first', 'component_first' as const),
        fc.constantFrom('overpayment', 'prepay_future' as const),
        fc.integer({ min: 0, max: 12 }),
        (outstandings, amount, order, strategy, excess, dueCount) => {
          const state: LoanState = {
            currency: 'USD',
            installments: outstandings.map((o, i) => ({
              seq: i + 1,
              dueOn: `2026-${String(i + 1).padStart(2, '0')}-01`,
              outstanding: o,
            })),
          };
          const asOf = `2026-${String(Math.max(dueCount, 1)).padStart(2, '0')}-01`;
          const a = allocatePayment(state, money(amount, 'USD'), { order: order as Component[], strategy, excess, asOf });
          const allocated = a.lines.reduce((s, l) => s + l.amount.amountMinor, 0n);
          expect(allocated + a.overpayment.amountMinor).toBe(amount);
          const used = new Map<string, bigint>();
          for (const l of a.lines) {
            expect(l.amount.amountMinor).toBeGreaterThan(0n);
            const key = `${l.seq}:${l.component}`;
            used.set(key, (used.get(key) ?? 0n) + l.amount.amountMinor);
          }
          for (const [key, v] of used) {
            const [seq, comp] = key.split(':') as [string, Component];
            expect(v).toBeLessThanOrEqual(outstandings[Number(seq) - 1]![comp]);
          }
          // Overpayment only when every eligible instalment is fully paid.
          if (a.overpayment.amountMinor > 0n) {
            const eligible = state.installments.filter((i) => excess === 'prepay_future' || i.dueOn <= asOf);
            const owed = eligible.reduce((s, i) => s + i.outstanding.penalty + i.outstanding.fee + i.outstanding.interest + i.outstanding.principal, 0n);
            expect(allocated).toBe(owed);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
