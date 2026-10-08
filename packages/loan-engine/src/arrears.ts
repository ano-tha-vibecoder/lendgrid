import { money, type Currency, type Money } from '@lendgrid/money';
import { addDays, addMonths, daysBetween, parseDate, type BusinessDate } from './dates.js';

export const ARREARS_BUCKETS = ['0', '1-7', '8-30', '31-60', '61-90', '90+'] as const;
export type ArrearsBucket = (typeof ARREARS_BUCKETS)[number];

export interface DueInstallment {
  seq: number;
  dueOn: BusinessDate;
  /** What is still owed on this instalment (all components), in minor units, ≥ 0. */
  outstandingMinor: bigint;
}

export interface Arrears {
  /** Days since the oldest unpaid instalment fell due; 0 when nothing is overdue. Due today is not yet overdue. */
  daysPastDue: number;
  bucket: ArrearsBucket;
  /** The due date the arrears run from (oldest unpaid), or null. */
  oldestDueOn: BusinessDate | null;
  /** Total unpaid on instalments due before `asOf`. */
  overdueMinor: bigint;
}

export function bucketFor(daysPastDue: number): ArrearsBucket {
  if (daysPastDue <= 0) return '0';
  if (daysPastDue <= 7) return '1-7';
  if (daysPastDue <= 30) return '8-30';
  if (daysPastDue <= 60) return '31-60';
  if (daysPastDue <= 90) return '61-90';
  return '90+';
}

/**
 * Ages a loan as of a business date (docs/02-PRODUCT.md §6.1 H). Pure: calendar-day arithmetic on UTC midnights, so
 * month ends, leap years and DST cannot shift the count. An instalment paid in full never counts, whatever its date.
 */
export function ageArrears(installments: readonly DueInstallment[], asOf: BusinessDate): Arrears {
  parseDate(asOf);
  let oldest: BusinessDate | null = null;
  let overdue = 0n;
  for (const i of installments) {
    if (i.outstandingMinor < 0n) throw new RangeError(`Instalment ${i.seq} has a negative balance`);
    if (i.outstandingMinor === 0n || i.dueOn >= asOf) continue;
    overdue += i.outstandingMinor;
    if (oldest === null || i.dueOn < oldest) oldest = i.dueOn;
  }
  const daysPastDue = oldest === null ? 0 : daysBetween(oldest, asOf);
  return { daysPastDue, bucket: bucketFor(daysPastDue), oldestDueOn: oldest, overdueMinor: overdue };
}

/** A product's late-payment penalty (packages/schemas PenaltyRule, amounts already in minor units). */
export type PenaltyRuleMinor =
  | { type: 'percent_of_arrears'; valueBps: number; per: 'day' | 'week' | 'month'; graceDays: number; capBpsOfPrincipal: number | null }
  | { type: 'fixed'; amountMinor: bigint; per: 'day' | 'week' | 'month'; graceDays: number; capBpsOfPrincipal: number | null };

export interface PenaltyContext {
  currency: Currency;
  principalMinor: bigint;
  /** Oldest unpaid due date (from ageArrears); null when not in arrears. */
  oldestDueOn: BusinessDate | null;
  /** Unpaid principal, interest and fees overdue (penalties excluded: no penalty on penalty). */
  overdueBaseMinor: bigint;
  /** Penalties already charged on this loan. */
  chargedMinor: bigint;
}

/** The dates a penalty is charged for an arrears episode: the first day after grace, then every period after that. */
export function isPenaltyDate(rule: Pick<PenaltyRuleMinor, 'per' | 'graceDays'>, oldestDueOn: BusinessDate, asOf: BusinessDate): boolean {
  const first = addDays(oldestDueOn, rule.graceDays + 1);
  if (asOf < first) return false;
  if (rule.per === 'day') return true;
  if (rule.per === 'week') return daysBetween(first, asOf) % 7 === 0;
  // Calendar months from the first charge, clamped to month end (31 Jan → 28/29 Feb → 31 Mar …).
  for (let k = 0; ; k++) {
    const d = addMonths(first, k);
    if (d === asOf) return true;
    if (d > asOf) return false;
  }
}

/**
 * The penalty to charge on `asOf` (zero on most days). Called once per business date by the daily job, which keys the
 * posting on the date, so re-running a day never charges twice. Never exceeds the in-duplum-style cap.
 */
export function penaltyDue(rule: PenaltyRuleMinor | null, ctx: PenaltyContext, asOf: BusinessDate): Money {
  const none = money(0n, ctx.currency);
  if (!rule || ctx.oldestDueOn === null || ctx.overdueBaseMinor <= 0n) return none;
  if (!isPenaltyDate(rule, ctx.oldestDueOn, asOf)) return none;
  // Percentages round half up to the minor unit.
  let charge = rule.type === 'fixed' ? rule.amountMinor : (ctx.overdueBaseMinor * BigInt(rule.valueBps) + 5_000n) / 10_000n;
  if (rule.capBpsOfPrincipal !== null) {
    const cap = (ctx.principalMinor * BigInt(rule.capBpsOfPrincipal)) / 10_000n;
    const room = cap - ctx.chargedMinor;
    if (room <= 0n) return none;
    if (charge > room) charge = room;
  }
  return charge > 0n ? money(charge, ctx.currency) : none;
}
