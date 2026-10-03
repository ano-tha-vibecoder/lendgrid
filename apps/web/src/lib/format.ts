/** Display helpers. Amounts arrive as string decimals and are formatted as strings: no floats touch money. */

const SYMBOL: Record<string, string> = { USD: 'US$', ZWG: 'ZiG ' };

export function formatMoney(decimal: string, currency: string): string {
  const negative = decimal.startsWith('-');
  const [whole = '0', frac = '00'] = (negative ? decimal.slice(1) : decimal).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '−' : ''}${SYMBOL[currency] ?? `${currency} `}${grouped}.${frac.padEnd(2, '0')}`;
}

/** Basis points as a percentage string, e.g. 1050 → "10.5%". */
export function formatBps(bps: number): string {
  const s = (bps / 100).toFixed(2).replace(/\.?0+$/, '');
  return `${s}%`;
}

export const formatRate = (bps: number, period: 'month' | 'year') => `${formatBps(bps)} per ${period}`;

/** Business dates (YYYY-MM-DD) as-is; timestamps in Africa/Harare, so "today" matches the lender's calendar. */
export function formatDate(iso: string): string {
  if (iso.length > 10) {
    return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Harare' });
  }
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export const LABELS = {
  segment: { informal_trader: 'Informal trader', sme: 'SME', agri: 'Agriculture', salary: 'Salary', group: 'Group', other: 'Other' },
  frequency: { weekly: 'Weekly', fortnightly: 'Fortnightly', monthly: 'Monthly', bullet: 'Bullet (one repayment)' },
  method: { flat: 'Flat', declining_equal_installment: 'Declining balance, equal instalments', declining_equal_principal: 'Declining balance, equal principal', none: 'Interest-free' },
  timing: { upfront_deducted: 'Deducted at disbursement', upfront_added: 'Added to first instalment', amortised: 'Spread across instalments' },
  borrower: { individual: 'Individual', business: 'Business', group: 'Group' },
  unit: { day: 'days', week: 'weeks', month: 'months' },
} as const;

/** Today's business date in Harare (YYYY-MM-DD). */
export const todayInHarare = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
