import { daysBetween, type BusinessDate } from './dates.js';
import type { Schedule } from './schedule.js';

export interface Cashflow {
  on: BusinessDate;
  /** Minor units, lender's perspective: money out (disbursement) negative, money in positive. */
  amountMinor: bigint;
}

export class AprError extends Error {
  readonly code = 'APR_UNDEFINED';
  constructor(message: string) {
    super(message);
    this.name = 'AprError';
  }
}

/**
 * Effective annual rate (IRR on actual/365 day counts, i.e. XIRR) of a set of cash flows,
 * in basis points. This is the disclosure rate for key-facts statements.
 *
 * Floating point is used here because the output is a rate for disclosure, not a money amount.
 */
export function computeAPR(cashflows: readonly Cashflow[]): number {
  if (!cashflows.some((c) => c.amountMinor < 0n) || !cashflows.some((c) => c.amountMinor > 0n)) {
    throw new AprError('APR needs at least one negative and one positive cash flow');
  }
  const origin = cashflows.reduce((min, c) => (c.on < min ? c.on : min), cashflows[0]!.on);
  const flows = cashflows.map((c) => ({ t: daysBetween(origin, c.on) / 365, v: Number(c.amountMinor) }));
  const npv = (rate: number) => flows.reduce((acc, f) => acc + f.v / Math.pow(1 + rate, f.t), 0);

  // NPV is monotonic in rate for a conventional loan (out first, in later). Bracket, then bisect.
  let lo = -0.999999;
  let hi = 1;
  const signLo = Math.sign(npv(lo));
  while (Math.sign(npv(hi)) === signLo) {
    hi *= 2;
    if (hi > 1e9) throw new AprError('APR does not converge');
  }
  for (let i = 0; i < 300 && hi - lo > 1e-12; i++) {
    const mid = (lo + hi) / 2;
    if (Math.sign(npv(mid)) === signLo) lo = mid;
    else hi = mid;
  }
  // `+ 0` normalises -0 to 0.
  return Math.round(((lo + hi) / 2) * 10_000) + 0;
}

/** Cash flows of a schedule from the lender's view: −net disbursed, then each instalment. */
export function scheduleCashflows(schedule: Schedule): Cashflow[] {
  return [
    { on: schedule.disbursementDate, amountMinor: -schedule.netDisbursed.amountMinor },
    ...schedule.installments.map((i) => ({ on: i.dueOn, amountMinor: i.totalDue.amountMinor })),
  ];
}

export function scheduleAPR(schedule: Schedule): number {
  return computeAPR(scheduleCashflows(schedule));
}
