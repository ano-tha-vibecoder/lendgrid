/**
 * Maps a product's terms onto the loan inputs the expert scorecard was built with (monthly term in months,
 * flat rate in % per month, fee in % of principal, amount in US dollars). Pure; does not change scoring.
 */
export interface ProductLoanTerms {
  currency: string;
  amountMinor: bigint;
  term: number;
  termUnit: 'day' | 'week' | 'month';
  interestRateBps: number;
  interestRatePeriod: 'month' | 'year';
  /** Percent fees in basis points; fixed fees are not represented in the scorecard. */
  percentFeesBps: number[];
}

export interface ScorecardLoan {
  amount: number;
  term: number;
  rate: number;
  fee: number;
}

export class ScorecardCurrencyError extends Error {
  readonly code = 'SCORING_CURRENCY_UNSUPPORTED';
  constructor(currency: string) {
    super(`The scorecard is calibrated in USD; ${currency} applications cannot be scored yet`);
  }
}

const DAYS_PER_MONTH = 365 / 12;
const WEEKS_PER_MONTH = 52 / 12;

export function scorecardLoan(t: ProductLoanTerms): ScorecardLoan {
  if (t.currency !== 'USD') throw new ScorecardCurrencyError(t.currency);
  const months = t.termUnit === 'month' ? t.term : t.termUnit === 'week' ? t.term / WEEKS_PER_MONTH : t.term / DAYS_PER_MONTH;
  return {
    amount: Number(t.amountMinor) / 100,
    // The scorecard accepts 1–24 whole months.
    term: Math.min(24, Math.max(1, Math.ceil(months - 1e-9))),
    rate: t.interestRatePeriod === 'month' ? t.interestRateBps / 100 : t.interestRateBps / 1200,
    fee: t.percentFeesBps.reduce((s, b) => s + b, 0) / 100,
  };
}
