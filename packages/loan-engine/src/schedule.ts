import { divRound, money, type Currency, type Money, type RoundingMode } from '@lendgrid/money';
import { parseDate, type BusinessDate } from './dates.js';
import {
  addPeriods,
  FREQUENCY_PERIOD,
  rateForPeriod,
  type RatePeriod,
  type RepaymentFrequency,
  type TermUnit,
} from './rates.js';

export type InterestMethod = 'flat' | 'declining_equal_installment' | 'declining_equal_principal' | 'none';

export type FeeTiming =
  /** Taken out of the disbursed amount; the borrower receives principal − fee. */
  | 'upfront_deducted'
  /** Charged in full with the first instalment. */
  | 'upfront_added'
  /** Spread evenly across all instalments. */
  | 'amortised';

export type FeeRule =
  | { code: string; type: 'percent'; valueBps: number; timing: FeeTiming }
  | { code: string; type: 'fixed'; amountMinor: bigint; timing: FeeTiming };

interface ScheduleInputBase {
  principal: Money;
  interestMethod: InterestMethod;
  interestRateBps: number;
  interestRatePeriod: RatePeriod;
  disbursementDate: BusinessDate;
  fees?: readonly FeeRule[];
  /** Rounding at instalment level; the final instalment absorbs residuals. Default `half_up`. */
  rounding?: RoundingMode;
}

export interface PeriodicScheduleInput extends ScheduleInputBase {
  repaymentFrequency: RepaymentFrequency;
  numberOfInstallments: number;
  /** Interest-free periods before the first instalment falls due. Default 0. */
  gracePeriods?: number;
}

export interface BulletScheduleInput extends ScheduleInputBase {
  repaymentFrequency: 'bullet';
  /** Loan term; the single repayment falls due at disbursement + term. */
  term: { count: number; unit: TermUnit };
}

export type ScheduleInput = PeriodicScheduleInput | BulletScheduleInput;

export interface ScheduledInstallment {
  seq: number;
  dueOn: BusinessDate;
  openingPrincipal: Money;
  principalDue: Money;
  interestDue: Money;
  feeDue: Money;
  totalDue: Money;
  closingPrincipal: Money;
}

export interface FeeCharge {
  code: string;
  timing: FeeTiming;
  amount: Money;
}

export interface Schedule {
  currency: Currency;
  principal: Money;
  disbursementDate: BusinessDate;
  /** Principal less fees deducted at disbursement. This is what the borrower receives. */
  netDisbursed: Money;
  fees: FeeCharge[];
  installments: ScheduledInstallment[];
  totals: { principal: Money; interest: Money; fees: Money; repayable: Money };
}

export class ScheduleInputError extends Error {
  readonly code = 'INVALID_SCHEDULE_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleInputError';
  }
}

/**
 * Splits `total` into `n` parts: parts 1..n−1 are `total/n` rounded, the last absorbs the residual.
 * Falls back to truncation when rounding up would leave the last part negative.
 */
function splitEven(total: bigint, n: number, rounding: RoundingMode): bigint[] {
  const count = BigInt(n);
  let regular = divRound(total, count, rounding);
  if (regular * (count - 1n) > total) regular = total / count;
  const parts = Array.from({ length: n }, () => regular);
  parts[n - 1] = total - regular * (count - 1n);
  return parts;
}

function feeAmount(rule: FeeRule, principal: bigint, rounding: RoundingMode): bigint {
  if (rule.type === 'percent') {
    if (!Number.isSafeInteger(rule.valueBps) || rule.valueBps < 0) {
      throw new ScheduleInputError(`Fee ${rule.code}: invalid valueBps`);
    }
    return divRound(principal * BigInt(rule.valueBps), 10_000n, rounding);
  }
  if (rule.amountMinor < 0n) throw new ScheduleInputError(`Fee ${rule.code}: negative amount`);
  return rule.amountMinor;
}

/** Exact level payment for an annuity: P·r / (1 − (1+r)^−n), with r = a/b, rounded once. */
function annuityPayment(principal: bigint, a: bigint, b: bigint, n: number, rounding: RoundingMode): bigint {
  const growth = (a + b) ** BigInt(n);
  const base = b ** BigInt(n);
  return divRound(principal * a * growth, b * (growth - base), rounding);
}

function validate(input: ScheduleInput): void {
  parseDate(input.disbursementDate);
  if (input.principal.amountMinor <= 0n) throw new ScheduleInputError('Principal must be positive');
  if (!Number.isSafeInteger(input.interestRateBps) || input.interestRateBps < 0) {
    throw new ScheduleInputError('interestRateBps must be a non-negative integer');
  }
  if (input.interestMethod === 'none' && input.interestRateBps !== 0) {
    throw new ScheduleInputError('interestMethod "none" requires interestRateBps = 0');
  }
  if (input.repaymentFrequency === 'bullet') {
    if (!Number.isSafeInteger(input.term.count) || input.term.count < 1) {
      throw new ScheduleInputError('Bullet term must be at least 1');
    }
  } else {
    if (!Number.isSafeInteger(input.numberOfInstallments) || input.numberOfInstallments < 1) {
      throw new ScheduleInputError('numberOfInstallments must be at least 1');
    }
    const grace = input.gracePeriods ?? 0;
    if (!Number.isSafeInteger(grace) || grace < 0) throw new ScheduleInputError('gracePeriods must be >= 0');
  }
}

/**
 * Generates a repayment schedule. Pure: no I/O, no clock, no floats.
 *
 * - `flat`: interest = principal × periodic rate × n, spread evenly.
 * - `declining_equal_installment`: level (annuity) payment; interest on the opening balance.
 * - `declining_equal_principal`: equal principal; interest on the opening balance.
 * - `none`: principal only.
 *
 * Bullet loans are a single instalment at disbursement + term with simple interest for the term.
 */
export function generateSchedule(input: ScheduleInput): Schedule {
  validate(input);
  const rounding = input.rounding ?? 'half_up';
  const currency = input.principal.currency;
  const P = input.principal.amountMinor;
  const m = (v: bigint) => money(v, currency);

  const bullet = input.repaymentFrequency === 'bullet';
  const period = bullet ? input.term : FREQUENCY_PERIOD[input.repaymentFrequency];
  const n = bullet ? 1 : input.numberOfInstallments;
  const grace = bullet ? 0 : (input.gracePeriods ?? 0);
  const { num: a, den: b } = rateForPeriod(input.interestRateBps, input.interestRatePeriod, period.unit, period.count);

  // Principal and interest per instalment.
  const principalParts: bigint[] = [];
  const interestParts: bigint[] = [];
  switch (input.interestMethod) {
    case 'none':
      principalParts.push(...splitEven(P, n, rounding));
      interestParts.push(...Array.from({ length: n }, () => 0n));
      break;
    case 'flat':
      principalParts.push(...splitEven(P, n, rounding));
      interestParts.push(...splitEven(divRound(P * a * BigInt(n), b, rounding), n, rounding));
      break;
    case 'declining_equal_principal': {
      principalParts.push(...splitEven(P, n, rounding));
      let balance = P;
      for (const p of principalParts) {
        interestParts.push(divRound(balance * a, b, rounding));
        balance -= p;
      }
      break;
    }
    case 'declining_equal_installment': {
      if (a === 0n) {
        principalParts.push(...splitEven(P, n, rounding));
        interestParts.push(...Array.from({ length: n }, () => 0n));
        break;
      }
      // Default: one fixed payment, the last instalment absorbs rounding (the usual contract convention).
      // Rounding the payment by under half a unit is amplified by ((1+r)^n − 1)/r; at high rates over
      // long terms that can clear the loan before the last instalment. In that case, re-amortise each
      // period instead: payment = annuity(remaining balance, remaining periods).
      const fixed = annuityPayment(P, a, b, n, rounding);
      const amortise = (paymentFor: (balance: bigint, remaining: number) => bigint) => {
        const principals: bigint[] = [];
        const interests: bigint[] = [];
        let balance = P;
        let clearsEarly = false;
        for (let i = 0; i < n; i++) {
          const interest = divRound(balance * a, b, rounding);
          let principal = i === n - 1 ? balance : paymentFor(balance, n - i) - interest;
          if (i < n - 1 && principal >= balance) clearsEarly = true;
          if (principal < 0n) principal = 0n;
          if (principal > balance) principal = balance;
          interests.push(interest);
          principals.push(principal);
          balance -= principal;
        }
        return { principals, interests, clearsEarly };
      };
      let result = amortise(() => fixed);
      if (result.clearsEarly) {
        result = amortise((balance, remaining) => annuityPayment(balance, a, b, remaining, rounding));
      }
      principalParts.push(...result.principals);
      interestParts.push(...result.interests);
      break;
    }
  }

  // Fees.
  const fees: FeeCharge[] = (input.fees ?? []).map((rule) => ({
    code: rule.code,
    timing: rule.timing,
    amount: m(feeAmount(rule, P, rounding)),
  }));
  const feeParts = Array.from({ length: n }, () => 0n);
  let deducted = 0n;
  for (const fee of fees) {
    const amt = fee.amount.amountMinor;
    if (fee.timing === 'upfront_deducted') deducted += amt;
    else if (fee.timing === 'upfront_added') feeParts[0] = feeParts[0]! + amt;
    else splitEven(amt, n, rounding).forEach((part, i) => (feeParts[i] = feeParts[i]! + part));
  }
  if (deducted >= P) throw new ScheduleInputError('Upfront deducted fees must be less than principal');

  // Assemble.
  const installments: ScheduledInstallment[] = [];
  let balance = P;
  for (let i = 0; i < n; i++) {
    const principal = principalParts[i]!;
    const interest = interestParts[i]!;
    const fee = feeParts[i]!;
    installments.push({
      seq: i + 1,
      dueOn: addPeriods(input.disbursementDate, period.unit, period.count, grace + i + 1),
      openingPrincipal: m(balance),
      principalDue: m(principal),
      interestDue: m(interest),
      feeDue: m(fee),
      totalDue: m(principal + interest + fee),
      closingPrincipal: m(balance - principal),
    });
    balance -= principal;
  }

  const totalInterest = interestParts.reduce((x, y) => x + y, 0n);
  const totalFees = fees.reduce((x, f) => x + f.amount.amountMinor, 0n);
  const scheduledFees = feeParts.reduce((x, y) => x + y, 0n);
  return {
    currency,
    principal: input.principal,
    disbursementDate: input.disbursementDate,
    netDisbursed: m(P - deducted),
    fees,
    installments,
    totals: {
      principal: m(P),
      interest: m(totalInterest),
      fees: m(totalFees),
      repayable: m(P + totalInterest + scheduledFees),
    },
  };
}
