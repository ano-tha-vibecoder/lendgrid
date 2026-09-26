import { money, type Currency, type Money } from '@lendgrid/money';
import { parseDate, type BusinessDate } from './dates.js';

export type Component = 'penalty' | 'fee' | 'interest' | 'principal';

export const DEFAULT_ALLOCATION_ORDER: readonly Component[] = ['penalty', 'fee', 'interest', 'principal'];

export interface OutstandingInstallment {
  seq: number;
  dueOn: BusinessDate;
  /** Amount still owed per component (due − paid − waived), in minor units, each ≥ 0. */
  outstanding: Record<Component, bigint>;
}

export interface LoanState {
  currency: Currency;
  installments: readonly OutstandingInstallment[];
}

export interface AllocationOptions {
  /** Order in which components are settled. Must list all four components once. */
  order?: readonly Component[];
  /**
   * - `installment_first` (default): settle the oldest instalment fully, component by component, then the next.
   * - `component_first`: settle a component across all due instalments (oldest first) before the next component.
   */
  strategy?: 'installment_first' | 'component_first';
  /** Instalments due on or before this date are paid first. Omit to treat every instalment as due. */
  asOf?: BusinessDate;
  /**
   * What to do with money left after all due instalments are settled:
   * - `overpayment` (default): return it as overpayment (held on the loan, e.g. for the next instalment).
   * - `prepay_future`: apply it to future instalments in schedule order using the same rules.
   */
  excess?: 'overpayment' | 'prepay_future';
}

export interface AllocationLine {
  seq: number;
  component: Component;
  amount: Money;
}

export interface Allocation {
  lines: AllocationLine[];
  byComponent: Record<Component, Money>;
  overpayment: Money;
}

export class AllocationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'AllocationError';
  }
}

function validateOrder(order: readonly Component[]): void {
  const expected = [...DEFAULT_ALLOCATION_ORDER].sort();
  if (order.length !== 4 || [...order].sort().some((c, i) => c !== expected[i])) {
    throw new AllocationError('INVALID_ALLOCATION_ORDER', `Allocation order must list each component once: ${order.join(',')}`);
  }
}

/**
 * Allocates a repayment across a loan's outstanding instalments. Pure: returns the allocation,
 * the caller persists it and posts the matching ledger entry.
 */
export function allocatePayment(loan: LoanState, payment: Money, options: AllocationOptions = {}): Allocation {
  if (payment.currency !== loan.currency) {
    throw new AllocationError('CURRENCY_MISMATCH', `Payment in ${payment.currency}, loan in ${loan.currency}`);
  }
  if (payment.amountMinor <= 0n) throw new AllocationError('INVALID_AMOUNT', 'Payment must be positive');
  const order = options.order ?? DEFAULT_ALLOCATION_ORDER;
  validateOrder(order);
  const strategy = options.strategy ?? 'installment_first';
  if (options.asOf !== undefined) parseDate(options.asOf);

  for (const inst of loan.installments) {
    for (const c of order) {
      if (inst.outstanding[c] < 0n) {
        throw new AllocationError('INVALID_LOAN_STATE', `Instalment ${inst.seq} has negative ${c}`);
      }
    }
  }

  const sorted = [...loan.installments].sort((x, y) => (x.dueOn === y.dueOn ? x.seq - y.seq : x.dueOn < y.dueOn ? -1 : 1));
  const isDue = (i: OutstandingInstallment) => options.asOf === undefined || i.dueOn <= options.asOf;
  const due = sorted.filter(isDue);
  const future = sorted.filter((i) => !isDue(i));

  let remaining = payment.amountMinor;
  const lines: AllocationLine[] = [];
  const take = (inst: OutstandingInstallment, component: Component) => {
    const amt = remaining < inst.outstanding[component] ? remaining : inst.outstanding[component];
    if (amt > 0n) {
      lines.push({ seq: inst.seq, component, amount: money(amt, loan.currency) });
      remaining -= amt;
    }
  };
  const settle = (group: OutstandingInstallment[]) => {
    if (strategy === 'installment_first') {
      for (const inst of group) for (const c of order) take(inst, c);
    } else {
      for (const c of order) for (const inst of group) take(inst, c);
    }
  };

  settle(due);
  if (remaining > 0n && options.excess === 'prepay_future') settle(future);

  const totals: Record<Component, bigint> = { penalty: 0n, fee: 0n, interest: 0n, principal: 0n };
  for (const line of lines) totals[line.component] += line.amount.amountMinor;
  return {
    lines,
    byComponent: {
      penalty: money(totals.penalty, loan.currency),
      fee: money(totals.fee, loan.currency),
      interest: money(totals.interest, loan.currency),
      principal: money(totals.principal, loan.currency),
    },
    overpayment: money(remaining, loan.currency),
  };
}
